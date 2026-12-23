import type { Highs } from 'highs';
import {
  getNodePurityMultiplier,
  type FactoryGraph,
  type MachineNode,
  type MergerNode,
  type PriorityMergerNode,
  type PrioritySplitterNode,
  type RateSplitterNode,
  type SinkNode,
  type SourceNode,
  type SplitterNode,
} from '../types/graph';
import {
  profileSupportsRateSplitter,
  type ModProfile,
  type ProfileMachine,
  type ProfileRecipe,
} from '../types/profile';
import type {
  BomEntry,
  EdgeDiagnostic,
  FactoryIoSummary,
  MachineSummaryEntry,
  PowerSummary,
  SccSummary,
  SolvedEdgeState,
  SolvedNodeState,
  SolverOptions,
  SolverResult,
} from '../types/solver';
import { powerShardsPerMachine } from '../utils/overclock';
import {
  clampOverclock,
  getSloopMultipliers as resolveSloopMultipliers,
  normalizeMachineNode,
  OVERCLOCK_POWER_EXPONENT,
} from '../utils/effectiveMachine';
import { flattenFactoryGraph, type FlatEdge, type FlatLeafNode } from './flatten';
import { getHighsInstance } from './highsLoader';
import { snapRational } from './rational';
import { computeTarjanSccs, computeWeakComponents } from './tarjan';

const EPS = 1e-6;

function fmtCoeff(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return '0';
  const digits = Math.abs(n) < 1e-4 ? 12 : 8;
  const s = n.toFixed(digits).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

// Planner constraints are baked into every MachineNode by normalizeMachineNode() right after flattening,
// so the solver internals always read the effective clock / Somersloop values.
function getSloopMultipliers(node: MachineNode, machine: ProfileMachine) {
  return resolveSloopMultipliers(node.somersloops, machine);
}

function getEffectiveOutputMult(node: MachineNode, machine: ProfileMachine): number {
  return getSloopMultipliers(node, machine).outputMult * getNodePurityMultiplier(node, machine);
}

function aggregateIngredients(
  list: ReadonlyArray<{ itemId: string; amount: number }>
): Array<{ itemId: string; amount: number }> {
  if (list.length <= 1) return list as Array<{ itemId: string; amount: number }>;
  const map = new Map<string, number>();
  for (const ing of list) {
    map.set(ing.itemId, (map.get(ing.itemId) ?? 0) + ing.amount);
  }
  return Array.from(map.entries(), ([itemId, amount]) => ({ itemId, amount }));
}

function getEffectiveMachineCount(node: Pick<MachineNode, 'machineCount'>): number {
  const raw = node.machineCount ?? 1;
  return Number.isFinite(raw) ? Math.max(0, raw) : 0;
}

function getMachineRate(
  amount: number,
  durationSec: number,
  node: MachineNode,
  outputMult = 1
): number {
  const count = getEffectiveMachineCount(node);
  const oc = clampOverclock(node.overclock || 1);
  return (amount / durationSec) * 60 * count * oc * outputMult;
}

function getEdgeCapacity(
  edge: FlatEdge,
  profile: ModProfile,
  options: SolverOptions
): number {
  const item = profile.items[edge.itemId];
  const isFluidOrGas = item && item.form !== 'solid';
  const tiers = isFluidOrGas ? profile.logistics.pipes : profile.logistics.belts;
  if (tiers.length === 0) return isFluidOrGas ? 600 : 780;

  if (edge.logisticsTierId) {
    const explicit = tiers.find((t) => t.id === edge.logisticsTierId);
    if (explicit) return explicit.ratePerMin;
  }

  const preferredId = isFluidOrGas
    ? options.selectedPipeTierId
    : options.selectedBeltTierId;
  if (preferredId) {
    const preferred = tiers.find((t) => t.id === preferredId);
    if (preferred) return preferred.ratePerMin;
  }

  return tiers[tiers.length - 1].ratePerMin;
}

interface ComponentSolveOutput {
  machineUtil: Map<string, number>;
  edgeFlow: Map<string, number>;
  lpStatus: string;
}

interface ComponentLpContext {
  nodeIds: string[];
  edges: FlatEdge[];
  leafNodes: Map<string, FlatLeafNode>;
  profile: ModProfile;
  inEdgesByNode: Map<string, FlatEdge[]>;
  outEdgesByNode: Map<string, FlatEdge[]>;
  /** Machines forced to 0 utilization (e.g. deadlocked cyclic SCCs). */
  forcedZeroMachines: Set<string>;
  /** Edges forced to 0 flow. */
  forcedZeroEdges: Set<string>;
  /** Upper-bound flow caps applied during splitter fairness pass. */
  edgeUpperCaps: Map<string, number>;
  /** Leaf node IDs belonging to any cyclic SCC in this component. */
  cyclicNodeIds: Set<string>;
  /** True when any cyclic SCC in this component contains an autoScale machine. */
  hasAutoScaleCycle: boolean;
}

interface LpSolveOverride {
  extraConstraints?: string[];
  minimizeEdgeIds?: string[];
}

function isPriorityMergerPrimaryIn(pm: PriorityMergerNode, edge: FlatEdge): boolean {
  return (
    edge.priority === 'primary' ||
    edge.targetHandle === 'in-priority' ||
    (pm.priorityEdgeId !== undefined && pm.priorityEdgeId === edge.id)
  );
}

function isMachineAutoScaled(
  node: MachineNode,
  recipe: ProfileRecipe | undefined,
  outEdges: FlatEdge[]
): boolean {
  if (!node.autoScale || !recipe) return false;
  if (getEffectiveMachineCount(node) <= 0) return false;
  if (recipe.inputs.length > 0) return true;
  const outputItemIds = new Set(recipe.outputs.map((o) => o.itemId));
  return outEdges.some((e) => outputItemIds.has(e.itemId));
}

function solveComponentLpCore(
  highs: Highs,
  ctx: ComponentLpContext,
  override?: LpSolveOverride
): ComponentSolveOutput {
  const machineVar = new Map<string, string>();
  const edgeVar = new Map<string, string>();
  const objTerms: string[] = [];
  const constraints: string[] = [];
  const bounds: string[] = [];
  let hasPositiveObjective = false;

  let uIdx = 0;
  let fIdx = 0;
  let cIdx = 0;

  // Check whether this connected component has at least one finite supply/demand anchor
  // (fixed machine, locked/capped source, rate-capped sink, or valve/rate-splitter cap).
  const hasComponentAnchor =
    ctx.nodeIds.some((nid) => {
      const n = ctx.leafNodes.get(nid);
      if (!n) return false;
      if (n.kind === 'machine') {
        const rec = ctx.profile.recipes[n.recipeId];
        return !isMachineAutoScaled(n, rec, ctx.outEdgesByNode.get(nid) ?? []);
      }
      if (n.kind === 'source') return !(n.autoSupply && !n.locked);
      if (n.kind === 'sink') return n.rateCapPerMin !== undefined;
      if (n.kind === 'rate_splitter' && profileSupportsRateSplitter(ctx.profile)) {
        return (n.outputLimits ?? []).some((l) => l !== null && l !== undefined);
      }
      return false;
    }) || ctx.edges.some((e) => e.rateLimitPerMin !== undefined);

  for (const id of ctx.nodeIds) {
    const node = ctx.leafNodes.get(id);
    if (node?.kind === 'machine') {
      const v = `u${uIdx++}`;
      machineVar.set(id, v);
      const effectiveCount = getEffectiveMachineCount(node);
      const isForcedZero = ctx.forcedZeroMachines.has(id) || effectiveCount <= 0;
      if (isForcedZero) {
        bounds.push(` 0 <= ${v} <= 0`);
      } else {
        const recipe = ctx.profile.recipes[node.recipeId];
        const machine = recipe ? ctx.profile.machines[recipe.machineId] : undefined;
        const outEdges = ctx.outEdgesByNode.get(id) ?? [];
        // Auto-scale machines can scale up to 1,000,000x when anchored by a downstream/upstream demand or supply limit
        // (supports megabases like 1,200 TPR/min); completely unanchored free-floating chains default to 1x nominal preview.
        const allowUnconstrained = isMachineAutoScaled(node, recipe, outEdges);
        const upper = allowUnconstrained ? (hasComponentAnchor ? 1000000 : 1) : 1;
        bounds.push(` 0 <= ${v} <= ${upper}`);

        const outputMult = recipe && machine ? getEffectiveOutputMult(node, machine) : 1;
        const totalOutRate =
          recipe && machine
            ? recipe.outputs.reduce(
                (acc, o) => acc + getMachineRate(o.amount, recipe.durationSec, node, outputMult),
                0
              )
            : 0;
        const totalInRate = recipe
          ? recipe.inputs.reduce((acc, i) => acc + getMachineRate(i.amount, recipe.durationSec, node, 1), 0)
          : 0;
        const nominalRate = totalOutRate > 0 ? totalOutRate : totalInRate;

        const isZeroInputExtractor =
          Boolean(recipe && recipe.inputs.length === 0) && machine?.category === 'extraction';
        const isInCycle = ctx.cyclicNodeIds.has(id);
        const isTerminalMachine = outEdges.length === 0;

        let uWeight: number;
        if (allowUnconstrained) {
          if (isInCycle) {
            // Tiny circulation penalty prevents neutral autoScale cycles (e.g. Packager <-> Unpackager)
            // from spinning up to 1e6 while still letting real external sinks/consumers drive needed flow.
            uWeight = -Math.max(1e-6, 1e-5 * nominalRate);
          } else if (isTerminalMachine) {
            // Unconnected terminal autoScale preview (e.g. free-floating 1x preview or source-anchored terminal)
            uWeight = Math.max(10, 0.1 * nominalRate);
          } else {
            // Strictly smaller than Overflow Sink penalty (-0.02) so autoSupply -> autoScale -> Overflow Sink
            // stays 0, while Normal Sink (+0.5) / Fixed Consumers (+0.1) easily pay for byproduct overflows.
            uWeight = Math.max(0.01, 0.005 * nominalRate);
          }
        } else if (isZeroInputExtractor) {
          // Rate-proportional extractor weight (+0.05/item > 0.02 overflow penalty)
          uWeight = Math.max(1, 0.05 * nominalRate);
        } else {
          // Rate-proportional fixed machine weight (+0.10/item > 0.02 overflow penalty) keeps objective
          // well-conditioned for float64 simplex even on 100k+/min megabase chains.
          uWeight = Math.max(10, 0.1 * nominalRate);
        }

        if (uWeight > 0) hasPositiveObjective = true;
        objTerms.push(`${uWeight >= 0 ? '+' : '-'} ${fmtCoeff(Math.abs(uWeight))} ${v}`);
      }
    }
  }

  for (const edge of ctx.edges) {
    const v = `f${fIdx++}`;
    edgeVar.set(edge.id, v);
    const sourceNode = ctx.leafNodes.get(edge.source);
    const targetNode = ctx.leafNodes.get(edge.target);

    if (ctx.forcedZeroEdges.has(edge.id)) {
      bounds.push(` 0 <= ${v} <= 0`);
    } else {
      const fairCap = ctx.edgeUpperCaps.get(edge.id);
      const valveCap =
        edge.rateLimitPerMin !== undefined && Number.isFinite(edge.rateLimitPerMin)
          ? Math.max(0, edge.rateLimitPerMin)
          : undefined;

      // Rate Splitter per-port cap (out-0, out-1, out-2) — only active on profiles supporting rate splitters
      const allowRateSplitter = profileSupportsRateSplitter(ctx.profile);
      let rateSplitterCap: number | undefined;
      if (allowRateSplitter && sourceNode?.kind === 'rate_splitter') {
        const rs = sourceNode as RateSplitterNode;
        const portIdx =
          edge.sourceHandle === 'out-0'
            ? 0
            : edge.sourceHandle === 'out-1'
              ? 1
              : edge.sourceHandle === 'out-2'
                ? 2
                : Math.min(
                    2,
                    Math.max(0, (ctx.outEdgesByNode.get(rs.id) ?? []).indexOf(edge))
                  );
        const lim = rs.outputLimits?.[portIdx];
        if (lim !== null && lim !== undefined && Number.isFinite(lim)) {
          rateSplitterCap = Math.max(0, lim);
        }
      }

      const caps = [fairCap, valveCap, rateSplitterCap].filter(
        (c): c is number => c !== undefined
      );
      const upperCap = caps.length > 0 ? Math.min(...caps) : undefined;

      if (upperCap !== undefined) {
        bounds.push(` 0 <= ${v} <= ${fmtCoeff(Math.max(0, upperCap))}`);
      } else {
        bounds.push(` 0 <= ${v} <= 100000000`);
      }
    }

    // Additive source-port and target-port edge modifiers (no mutually exclusive else-if shadowing).
    // Intermediate logistics hops carry 0 base weight so long chains into an Overflow Sink never turn positive.
    // Priority Merger [PRI] carries 0 (not positive) so cyclic loops with autoScale machines cannot farm
    // positive objective by spinning internally; [SEC] carries -0.001 and solveComponentLp enforces
    // Priority Merger [PRI] > [SEC] lexicographically against upstream machines.
    const targetIsOverflowSink =
      targetNode?.kind === 'sink' && Boolean((targetNode as SinkNode).isOverflowSink);
    const isInternalAutoScaleCycleEdge =
      ctx.cyclicNodeIds.has(edge.source) &&
      ctx.cyclicNodeIds.has(edge.target) &&
      ctx.hasAutoScaleCycle;

    let sourceMod = 0;
    if (!targetIsOverflowSink && !isInternalAutoScaleCycleEdge && sourceNode?.kind === 'priority_splitter') {
      const ps = sourceNode as PrioritySplitterNode;
      const isPrimaryOut =
        edge.priority === 'primary' ||
        edge.sourceHandle === 'out-priority' ||
        (ps.priorityEdgeId !== undefined && ps.priorityEdgeId === edge.id);
      sourceMod = isPrimaryOut ? 0.2 : 0;
    } else if (
      !targetIsOverflowSink &&
      !isInternalAutoScaleCycleEdge &&
      profileSupportsRateSplitter(ctx.profile) &&
      sourceNode?.kind === 'rate_splitter'
    ) {
      const rs = sourceNode as RateSplitterNode;
      const portIdx =
        edge.sourceHandle === 'out-0'
          ? 0
          : edge.sourceHandle === 'out-1'
            ? 1
            : edge.sourceHandle === 'out-2'
              ? 2
              : Math.min(
                  2,
                  Math.max(0, (ctx.outEdgesByNode.get(rs.id) ?? []).indexOf(edge))
                );
      const hasLimit = rs.outputLimits?.[portIdx] !== null && rs.outputLimits?.[portIdx] !== undefined;
      // Rate-capped outputs are filled up to their exact set rate before unlimited overflow ports
      sourceMod = hasLimit ? 0.15 : 0;
    }

    let targetMod = 0;
    if (targetNode?.kind === 'priority_merger') {
      const pm = targetNode as PriorityMergerNode;
      const isPrimaryIn = isPriorityMergerPrimaryIn(pm, edge);
      // [PRI] = 0, [SEC] = -0.001 so [PRI] beats [SEC] without rewarding internal loop spinning,
      // while passive Source -> PM[SEC] -> Normal Sink (+0.5) still flows cleanly (+0.499 > 0).
      targetMod = isPrimaryIn ? 0 : -0.001;
    } else if (targetNode?.kind === 'sink') {
      targetMod = targetIsOverflowSink ? -0.02 : 0.5;
    }

    const weight = sourceMod + targetMod;
    if (Math.abs(weight) > 1e-12) {
      if (weight > 0) hasPositiveObjective = true;
      objTerms.push(`${weight >= 0 ? '+' : '-'} ${fmtCoeff(Math.abs(weight))} ${v}`);
    }
  }

  if (uIdx === 0 && fIdx === 0) {
    return {
      machineUtil: new Map(),
      edgeFlow: new Map(),
      lpStatus: 'Optimal',
    };
  }

  // Node constraints
  for (const id of ctx.nodeIds) {
    const node = ctx.leafNodes.get(id);
    if (!node) continue;
    const inEdges = ctx.inEdgesByNode.get(id) ?? [];
    const outEdges = ctx.outEdgesByNode.get(id) ?? [];

    if (node.kind === 'source') {
      const src = node as SourceNode;
      const matchingOut: string[] = [];
      for (const e of outEdges) {
        const fv = edgeVar.get(e.id);
        if (!fv) continue;
        if (e.itemId === src.itemId) {
          matchingOut.push(fv);
        } else {
          constraints.push(` c${cIdx++}: ${fv} = 0`);
        }
      }
      if (matchingOut.length > 0 && !(src.autoSupply && !src.locked)) {
        const rate = Math.max(0, src.ratePerMin || 0);
        constraints.push(` c${cIdx++}: ${matchingOut.join(' + ')} <= ${fmtCoeff(rate)}`);
      }
    } else if (node.kind === 'sink') {
      const sink = node as SinkNode;
      const validIn: string[] = [];
      for (const e of inEdges) {
        const fv = edgeVar.get(e.id);
        if (!fv) continue;
        if (sink.itemId && e.itemId !== sink.itemId) {
          constraints.push(` c${cIdx++}: ${fv} = 0`);
        } else {
          validIn.push(fv);
        }
      }
      if (sink.rateCapPerMin !== undefined && validIn.length > 0) {
        constraints.push(
          ` c${cIdx++}: ${validIn.join(' + ')} <= ${fmtCoeff(Math.max(0, sink.rateCapPerMin))}`
        );
      }
    } else if (
      node.kind === 'splitter' ||
      node.kind === 'priority_splitter' ||
      node.kind === 'rate_splitter' ||
      node.kind === 'merger' ||
      node.kind === 'priority_merger'
    ) {
      const itemSet = new Set<string>();
      for (const e of inEdges) itemSet.add(e.itemId);
      for (const e of outEdges) itemSet.add(e.itemId);

      for (const itemId of itemSet) {
        const ins = inEdges
          .filter((e) => e.itemId === itemId)
          .map((e) => edgeVar.get(e.id)!)
          .filter(Boolean);
        const outs = outEdges
          .filter((e) => e.itemId === itemId)
          .map((e) => edgeVar.get(e.id)!)
          .filter(Boolean);
        if (ins.length === 0 && outs.length === 0) continue;
        const lhsParts: string[] = [];
        for (const v of ins) lhsParts.push(`+ ${v}`);
        for (const v of outs) lhsParts.push(`- ${v}`);
        constraints.push(` c${cIdx++}: ${lhsParts.join(' ')} = 0`);
      }
    } else if (node.kind === 'machine') {
      const mNode = node as MachineNode;
      const uv = machineVar.get(id)!;
      const recipe = ctx.profile.recipes[mNode.recipeId];
      const machine = recipe ? ctx.profile.machines[recipe.machineId] : undefined;

      if (!recipe || !machine) {
        constraints.push(` c${cIdx++}: ${uv} = 0`);
        for (const e of [...inEdges, ...outEdges]) {
          const fv = edgeVar.get(e.id);
          if (fv) constraints.push(` c${cIdx++}: ${fv} = 0`);
        }
        continue;
      }

      const outputMult = getEffectiveOutputMult(mNode, machine);
      const inputItemIds = new Set(recipe.inputs.map((i) => i.itemId));
      const outputItemIds = new Set(recipe.outputs.map((o) => o.itemId));

      // Zero out mismatched edges
      for (const e of inEdges) {
        if (!inputItemIds.has(e.itemId)) {
          const fv = edgeVar.get(e.id);
          if (fv) constraints.push(` c${cIdx++}: ${fv} = 0`);
        }
      }
      for (const e of outEdges) {
        if (!outputItemIds.has(e.itemId)) {
          const fv = edgeVar.get(e.id);
          if (fv) constraints.push(` c${cIdx++}: ${fv} = 0`);
        }
      }

      // Input stoichiometric equality (aggregated per itemId for multi-slot duplicate items)
      for (const inp of aggregateIngredients(recipe.inputs)) {
        const rate = getMachineRate(inp.amount, recipe.durationSec, mNode, 1);
        const matchingIn = inEdges
          .filter((e) => e.itemId === inp.itemId)
          .map((e) => edgeVar.get(e.id)!)
          .filter(Boolean);
        if (matchingIn.length === 0) {
          constraints.push(` c${cIdx++}: ${uv} = 0`);
        } else {
          constraints.push(
            ` c${cIdx++}: ${matchingIn.join(' + ')} - ${fmtCoeff(rate)} ${uv} = 0`
          );
        }
      }

      // Output stoichiometric equality:
      // - If the machine has NO outgoing edges at all (terminal producer), allow it to produce freely.
      // - Otherwise (at least one output wired downstream), EVERY output must have a valid sink/consumer
      //   so unconsumed byproducts realistically block the machine!
      const hasAnyConnectedOutput = outEdges.some((e) => outputItemIds.has(e.itemId));
      if (hasAnyConnectedOutput) {
        for (const out of aggregateIngredients(recipe.outputs)) {
          const rate = getMachineRate(out.amount, recipe.durationSec, mNode, outputMult);
          const matchingOut = outEdges
            .filter((e) => e.itemId === out.itemId)
            .map((e) => edgeVar.get(e.id)!)
            .filter(Boolean);
          if (matchingOut.length === 0) {
            // Unconnected byproduct on an active multi-output machine blocks production!
            constraints.push(` c${cIdx++}: ${uv} = 0`);
          } else {
            constraints.push(
              ` c${cIdx++}: ${matchingOut.join(' + ')} - ${fmtCoeff(rate)} ${uv} = 0`
            );
          }
        }
      }
    }
  }

  if (override?.extraConstraints) {
    for (const rawC of override.extraConstraints) {
      // Substitute edge IDs wrapped in `@edgeId@` with their LP variable names
      const resolved = rawC.replace(/@([^@]+)@/g, (_, eid: string) => edgeVar.get(eid) ?? '0');
      constraints.push(` c${cIdx++}: ${resolved}`);
    }
  }

  const isMinimizeMode = Boolean(override?.minimizeEdgeIds && override.minimizeEdgeIds.length > 0);
  const firstVar = machineVar.values().next().value ?? edgeVar.values().next().value ?? 'u0';
  let objLine: string;
  if (isMinimizeMode) {
    const minTerms = override!.minimizeEdgeIds!
      .map((eid) => edgeVar.get(eid))
      .filter((v): v is string => Boolean(v))
      .map((v) => `+ 1 ${v}`);
    objLine = minTerms.length > 0 ? minTerms.join(' ') : `0 ${firstVar}`;
  } else {
    objLine = objTerms.length > 0 ? objTerms.join(' ') : `0 ${firstVar}`;
  }

  const lpLines = [
    isMinimizeMode ? 'Minimize' : 'Maximize',
    ` obj: ${objLine}`,
    'Subject To',
    ...(constraints.length > 0 ? constraints : [` c_dummy: 0 ${firstVar} <= 1`]),
    'Bounds',
    ...bounds,
    'End',
  ];

  // Guard presolve performance vs HiGHS WASM presolve precision bugs:
  // - For components <= 600 vars (vast majority of factories), direct simplex (`presolve: 'off'`)
  //   runs in < 10 ms and avoids presolve false-Infeasible / Obj=0 collapses on near-equal (~1e-7) rates.
  // - For very large components (> 600 vars), try presolve first and fall back to `presolve: 'off'`
  //   whenever Status !== 'Optimal' or a positive-objective maximize LP collapses to Obj <= EPS.
  const totalVars = uIdx + fIdx;
  const lpText = lpLines.join('\n');
  let solution =
    totalVars <= 600 ? highs.solve(lpText, { presolve: 'off' }) : highs.solve(lpText);
  if (
    totalVars > 600 &&
    (solution.Status !== 'Optimal' ||
      (!isMinimizeMode &&
        hasPositiveObjective &&
        (!Number.isFinite(solution.ObjectiveValue) || solution.ObjectiveValue <= EPS)))
  ) {
    const retry = highs.solve(lpText, { presolve: 'off' });
    if (retry.Status === 'Optimal') {
      solution = retry;
    }
  }
  const machineUtil = new Map<string, number>();
  const edgeFlow = new Map<string, number>();

  for (const [id, v] of machineVar.entries()) {
    const col = solution.Columns?.[v];
    const primal = col && 'Primal' in col ? col.Primal : 0;
    const val = Number.isFinite(primal) ? Math.max(0, primal) : 0;
    machineUtil.set(id, val < 1e-9 ? 0 : val);
  }
  for (const [id, v] of edgeVar.entries()) {
    const col = solution.Columns?.[v];
    const primal = col && 'Primal' in col ? col.Primal : 0;
    const val = Number.isFinite(primal) ? Math.max(0, primal) : 0;
    edgeFlow.set(id, val < 1e-9 ? 0 : val);
  }

  return {
    machineUtil,
    edgeFlow,
    lpStatus: solution.Status ?? 'Unknown',
  };
}

/**
 * Solves a component LP and lexicographically enforces Priority Merger semantics:
 * an upstream fixed machine on `[SEC]` can never outbid a `[PRI]` input (even when `[PRI]`
 * has an overflow escape) by first preserving Priority Merger throughput, minimizing `[SEC]`
 * flow, and then re-maximizing all remaining factory production under the exact `[SEC]` cap.
 */
function solveComponentLp(highs: Highs, ctx: ComponentLpContext): ComponentSolveOutput {
  let sol = solveComponentLpCore(highs, ctx);
  if (sol.lpStatus !== 'Optimal') return sol;

  const pmInfos = ctx.nodeIds
    .map((id) => ctx.leafNodes.get(id))
    .filter((n): n is PriorityMergerNode => n?.kind === 'priority_merger')
    .map((pm) => {
      const ins = (ctx.inEdgesByNode.get(pm.id) ?? []).filter((e) => !ctx.forcedZeroEdges.has(e.id));
      const outs = (ctx.outEdgesByNode.get(pm.id) ?? []).filter((e) => !ctx.forcedZeroEdges.has(e.id));
      const priIns = ins.filter((e) => isPriorityMergerPrimaryIn(pm, e));
      const secIns = ins.filter((e) => !isPriorityMergerPrimaryIn(pm, e));
      return { pm, priIns, secIns, outs };
    })
    .filter((info) => info.priIns.length > 0 && info.secIns.length > 0 && info.outs.length > 0);

  if (pmInfos.length === 0) return sol;

  // Determine if any Priority Merger feeds another Priority Merger's [SEC] input so we
  // resolve downstream mergers before upstream mergers (at most 2 passes for nested chains).
  const secUpstreamOf = new Map<string, Set<string>>();
  for (const info of pmInfos) {
    const reached = new Set<string>();
    const queue = info.secIns.map((e) => e.source);
    const visited = new Set<string>(queue);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      reached.add(cur);
      for (const ie of ctx.inEdgesByNode.get(cur) ?? []) {
        if (!ctx.forcedZeroEdges.has(ie.id) && !visited.has(ie.source)) {
          visited.add(ie.source);
          queue.push(ie.source);
        }
      }
    }
    secUpstreamOf.set(info.pm.id, reached);
  }

  const remaining = new Map(pmInfos.map((info) => [info.pm.id, info]));
  const lockedSecConstraints: string[] = [];

  for (let pass = 0; pass < pmInfos.length && remaining.size > 0; pass++) {
    // Pick mergers that are NOT upstream of any still-remaining merger's [SEC] port
    const batch = Array.from(remaining.values()).filter((cand) => {
      for (const other of remaining.values()) {
        if (other.pm.id === cand.pm.id) continue;
        if (secUpstreamOf.get(other.pm.id)?.has(cand.pm.id)) return false;
      }
      return true;
    });
    const toProcess = batch.length > 0 ? batch : Array.from(remaining.values());

    for (const info of toProcess) remaining.delete(info.pm.id);

    // Only invoke the lexicographic pass when at least one merger in this batch actually draws [SEC] flow
    const activeBatch = toProcess.filter((info) =>
      info.secIns.some((e) => (sol.edgeFlow.get(e.id) ?? 0) > EPS)
    );
    if (activeBatch.length === 0) continue;

    const relTol = (v: number) => Math.min(1e-5, Math.max(1e-10, Math.abs(v) * 1e-6));
    const floorConstraints: string[] = [...lockedSecConstraints];
    const minimizeEdgeIds: string[] = [];
    const batchSecOnlyNodes = new Set<string>();
    for (const info of activeBatch) {
      const outFlow = info.outs.reduce((acc, e) => acc + (sol.edgeFlow.get(e.id) ?? 0), 0);
      if (outFlow > EPS) {
        const outSumExpr = info.outs.map((e) => `@${e.id}@`).join(' + ');
        floorConstraints.push(`${outSumExpr} >= ${fmtCoeff(Math.max(0, outFlow - relTol(outFlow)))}`);
      }
      for (const e of info.secIns) {
        minimizeEdgeIds.push(e.id);
      }
      for (const nid of secUpstreamOf.get(info.pm.id) ?? []) {
        if (!ctx.cyclicNodeIds.has(nid)) {
          batchSecOnlyNodes.add(nid);
        }
      }
    }

    // Preserve non-[SEC]-side Normal Sinks and upstream Priority Splitter [PRI] deliveries so
    // minimizing [SEC] flow can neither steal items from an upstream Priority Splitter [PRI] port
    // nor starve an external Sink to spin a neutral cycle internally.
    for (const nid of ctx.nodeIds) {
      const n = ctx.leafNodes.get(nid);
      if (!n) continue;
      if (n.kind === 'sink' && !n.isOverflowSink) {
        const validIns = (ctx.inEdgesByNode.get(nid) ?? []).filter(
          (e) => !ctx.forcedZeroEdges.has(e.id)
        );
        if (validIns.length === 0) continue;
        // Do not lock side-output sinks fed solely by throttled [SEC] upstream machines (e.g. Empty Canisters from Unpackage Water)
        if (validIns.every((e) => batchSecOnlyNodes.has(e.source))) continue;
        const sinkFlow = validIns.reduce((acc, e) => acc + (sol.edgeFlow.get(e.id) ?? 0), 0);
        if (sinkFlow > EPS) {
          const sumExpr = validIns.map((e) => `@${e.id}@`).join(' + ');
          floorConstraints.push(`${sumExpr} >= ${fmtCoeff(Math.max(0, sinkFlow - relTol(sinkFlow)))}`);
        }
      } else if (n.kind === 'priority_splitter' && !batchSecOnlyNodes.has(nid)) {
        const ps = n as PrioritySplitterNode;
        for (const e of ctx.outEdgesByNode.get(nid) ?? []) {
          if (ctx.forcedZeroEdges.has(e.id)) continue;
          const isPrimaryOut =
            e.priority === 'primary' ||
            e.sourceHandle === 'out-priority' ||
            (ps.priorityEdgeId !== undefined && ps.priorityEdgeId === e.id);
          if (!isPrimaryOut) continue;
          const tgt = ctx.leafNodes.get(e.target);
          if (tgt?.kind === 'sink' && tgt.isOverflowSink) continue;
          const priFlow = sol.edgeFlow.get(e.id) ?? 0;
          if (priFlow > EPS) {
            floorConstraints.push(`@${e.id}@ >= ${fmtCoeff(Math.max(0, priFlow - relTol(priFlow)))}`);
          }
        }
      }
    }

    const minSol = solveComponentLpCore(highs, ctx, {
      extraConstraints: floorConstraints,
      minimizeEdgeIds,
    });
    if (minSol.lpStatus !== 'Optimal') continue;

    let anySecReduced = false;
    for (const info of activeBatch) {
      const prevSec = info.secIns.reduce((acc, e) => acc + (sol.edgeFlow.get(e.id) ?? 0), 0);
      const minSec = info.secIns.reduce((acc, e) => acc + (minSol.edgeFlow.get(e.id) ?? 0), 0);
      const reduceThreshold = Math.min(1e-4, Math.max(1e-9, prevSec * 1e-4));
      if (minSec < prevSec - reduceThreshold) {
        anySecReduced = true;
      }
      const secSumExpr = info.secIns.map((e) => `@${e.id}@`).join(' + ');
      lockedSecConstraints.push(
        `${secSumExpr} <= ${fmtCoeff(minSec + relTol(Math.max(minSec, prevSec)))}`
      );
    }

    if (anySecReduced) {
      const reSolved = solveComponentLpCore(highs, ctx, {
        extraConstraints: lockedSecConstraints,
      });
      if (reSolved.lpStatus === 'Optimal') {
        sol = reSolved;
      }
    }
  }

  return sol;
}

/**
 * Checks whether a recycled item leaving `producerNodeId` has a drainage path to a Sink
 * without passing through `blockedMergerId`.
 */
function hasOverflowEscape(
  producerNodeId: string,
  itemId: string,
  blockedMergerId: string,
  leafNodes: Map<string, FlatLeafNode>,
  outEdgesByNode: Map<string, FlatEdge[]>
): boolean {
  const visited = new Set<string>([blockedMergerId]);
  const queue: string[] = [producerNodeId];
  visited.add(producerNodeId);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const e of outEdgesByNode.get(cur) ?? []) {
      if (e.itemId !== itemId) continue;
      if (visited.has(e.target)) continue;
      const tgt = leafNodes.get(e.target);
      if (!tgt) continue;
      if (tgt.kind === 'sink') return true;
      if (
        tgt.kind === 'splitter' ||
        tgt.kind === 'priority_splitter' ||
        tgt.kind === 'rate_splitter' ||
        tgt.kind === 'merger' ||
        tgt.kind === 'priority_merger'
      ) {
        visited.add(e.target);
        queue.push(e.target);
      }
    }
  }
  return false;
}

/**
 * Estimates maximum upstream supply push rate on an external edge entering a merger.
 */
function estimateUpstreamPushRate(
  edge: FlatEdge,
  leafNodes: Map<string, FlatLeafNode>,
  inEdgesByNode: Map<string, FlatEdge[]>,
  profile: ModProfile,
  visited = new Set<string>()
): number {
  if (visited.has(edge.source)) return 0;
  visited.add(edge.source);
  const src = leafNodes.get(edge.source);
  if (!src) return 0;

  if (src.kind === 'source') {
    if (src.itemId !== edge.itemId) return 0;
    return src.autoSupply && !src.locked ? 1_000_000 : Math.max(0, src.ratePerMin || 0);
  }
  if (src.kind === 'machine') {
    const recipe = profile.recipes[src.recipeId];
    const machine = recipe ? profile.machines[recipe.machineId] : undefined;
    if (!recipe || !machine) return 0;
    const outAmount = recipe.outputs
      .filter((o) => o.itemId === edge.itemId)
      .reduce((acc, o) => acc + o.amount, 0);
    if (outAmount <= 0) return 0;
    const outputMult = getEffectiveOutputMult(src, machine);
    return getMachineRate(outAmount, recipe.durationSec, src, outputMult);
  }
  if (
    src.kind === 'splitter' ||
    src.kind === 'priority_splitter' ||
    src.kind === 'rate_splitter' ||
    src.kind === 'merger' ||
    src.kind === 'priority_merger'
  ) {
    let sum = 0;
    for (const ie of inEdgesByNode.get(src.id) ?? []) {
      if (ie.itemId === edge.itemId) {
        sum += estimateUpstreamPushRate(ie, leafNodes, inEdgesByNode, profile, visited);
      }
    }
    return sum;
  }
  return 0;
}

interface DeadlockInfo {
  sccId: number;
  mergerId: string;
  itemId: string;
  cyclicEdges: FlatEdge[];
  recycleRatio: number;
  freshPushRate: number;
  headroom: number;
  reason: string;
}

/**
 * Bounded iterative max-min water-filling fairness pass for splitters.
 * Ensures starved splitters divide supply evenly across unsaturated outputs (max 16 iterations),
 * while preserving 100% of total feasible flow when some outputs saturate early.
 */
function runSplitterFairnessPass(
  highs: Highs,
  ctx: ComponentLpContext,
  initial: ComponentSolveOutput,
  maxIterations: number
): ComponentSolveOutput {
  const allowRateSplitter = profileSupportsRateSplitter(ctx.profile);
  const splitters = ctx.nodeIds
    .map((id) => ctx.leafNodes.get(id))
    .filter(
      (n): n is SplitterNode =>
        n?.kind === 'splitter' || (!allowRateSplitter && n?.kind === 'rate_splitter')
    )
    .filter((s) => (ctx.outEdgesByNode.get(s.id)?.length ?? 0) >= 2);

  if (splitters.length === 0) return initial;

  // Determine whether a splitter's downstream branches are ALREADY 100% satisfied in `initial`.
  // Unstarved splitters (where every consumer already runs at 100% demand) must never be clamped!
  const isBranchFullySatisfied = (startEdge: FlatEdge): boolean => {
    const visited = new Set<string>();
    const queue: string[] = [startEdge.target];
    let sawTerminalConsumer = false;

    while (queue.length > 0) {
      const nid = queue.shift()!;
      if (visited.has(nid)) continue;
      visited.add(nid);
      const node = ctx.leafNodes.get(nid);
      if (!node) continue;

      if (node.kind === 'machine') {
        sawTerminalConsumer = true;
        if (node.autoScale) return false;
        if ((initial.machineUtil.get(nid) ?? 0) < 1 - 1e-4) return false;
      } else if (node.kind === 'sink') {
        if (node.isOverflowSink) continue;
        sawTerminalConsumer = true;
        if (node.rateCapPerMin === undefined) return false;
        const inSum = (ctx.inEdgesByNode.get(nid) ?? []).reduce(
          (acc, e) => acc + (initial.edgeFlow.get(e.id) ?? 0),
          0
        );
        if (inSum < node.rateCapPerMin - 1e-4) return false;
      } else {
        for (const out of ctx.outEdgesByNode.get(nid) ?? []) {
          if (!ctx.forcedZeroEdges.has(out.id)) {
            queue.push(out.target);
          }
        }
      }
    }
    return sawTerminalConsumer;
  };

  const activeSplitters = splitters.filter((sp) => {
    const outs = (ctx.outEdgesByNode.get(sp.id) ?? []).filter((e) => {
      if (ctx.forcedZeroEdges.has(e.id)) return false;
      const tgt = ctx.leafNodes.get(e.target);
      return !(tgt?.kind === 'sink' && tgt.isOverflowSink);
    });
    if (outs.length < 2) return false;
    return !outs.every((e) => isBranchFullySatisfied(e));
  });

  if (activeSplitters.length === 0) return initial;

  // Identify downstream reachability among active splitters so:
  // 1) Throughput preservation checks only root active splitters (avoiding double-counting cascaded splitters)
  // 2) Whenever an upstream splitter updates its caps, downstream splitters reset their supply budget & caps
  const activeSplitterIds = new Set(activeSplitters.map((s) => s.id));
  const downstreamSplitters = new Map<string, Set<string>>();
  const hasUpstreamSplitter = new Set<string>();

  for (const sp of activeSplitters) {
    const reached = new Set<string>();
    const visited = new Set<string>([sp.id]);
    const queue: string[] = [];
    for (const out of ctx.outEdgesByNode.get(sp.id) ?? []) {
      if (!ctx.forcedZeroEdges.has(out.id)) queue.push(out.target);
    }
    while (queue.length > 0) {
      const nid = queue.shift()!;
      if (visited.has(nid)) continue;
      visited.add(nid);
      if (activeSplitterIds.has(nid)) {
        reached.add(nid);
        hasUpstreamSplitter.add(nid);
      }
      for (const out of ctx.outEdgesByNode.get(nid) ?? []) {
        if (!ctx.forcedZeroEdges.has(out.id)) queue.push(out.target);
      }
    }
    downstreamSplitters.set(sp.id, reached);
  }

  const rootActiveSplitters = activeSplitters.filter((s) => !hasUpstreamSplitter.has(s.id));
  const throughputCheckSplitters =
    rootActiveSplitters.length > 0 ? rootActiveSplitters : activeSplitters;

  const totalRootSplitterFlow = (sol: ComponentSolveOutput): number => {
    let sum = 0;
    for (const sp of throughputCheckSplitters) {
      for (const e of ctx.inEdgesByNode.get(sp.id) ?? []) {
        sum += sol.edgeFlow.get(e.id) ?? 0;
      }
    }
    return sum;
  };
  const initialRootSplitterFlow = totalRootSplitterFlow(initial);

  let current = initial;
  const edgeCaps = new Map<string, number>(ctx.edgeUpperCaps);
  // Track branches observed to saturate below their allotted fair share
  const saturatedFlow = new Map<string, number>();
  // Track each splitter's available supply budget (reset for downstream splitters whenever an upstream splitter changes)
  const supplyBudget = new Map<string, number>();
  for (const sp of activeSplitters) {
    const ins = ctx.inEdgesByNode.get(sp.id) ?? [];
    supplyBudget.set(
      sp.id,
      ins.reduce((acc, e) => acc + (initial.edgeFlow.get(e.id) ?? 0), 0)
    );
  }
  const invalidatedSplitters = new Set<string>();

  for (let iter = 0; iter < maxIterations; iter++) {
    let anyChanged = false;
    const newlyInvalidated = new Set<string>();

    for (const splitter of activeSplitters) {
      // If an upstream splitter already updated in this iteration, defer this downstream splitter to next iteration
      if (newlyInvalidated.has(splitter.id)) continue;

      // Do not force equal-share splitting into an Overflow Sink — overflow sinks only take excess!
      const outs = (ctx.outEdgesByNode.get(splitter.id) ?? []).filter((e) => {
        if (ctx.forcedZeroEdges.has(e.id)) return false;
        const tgt = ctx.leafNodes.get(e.target);
        if (tgt?.kind === 'sink' && tgt.isOverflowSink) return false;
        return true;
      });
      if (outs.length < 2) continue;

      const ins = ctx.inEdgesByNode.get(splitter.id) ?? [];
      const currentInflow = ins.reduce((acc, e) => acc + (current.edgeFlow.get(e.id) ?? 0), 0);

      // Reset downstream splitter's budget & prior caps after an upstream splitter settled
      if (invalidatedSplitters.has(splitter.id)) {
        invalidatedSplitters.delete(splitter.id);
        supplyBudget.set(splitter.id, currentInflow);
        for (const e of outs) {
          saturatedFlow.delete(e.id);
          if (ctx.edgeUpperCaps.has(e.id)) {
            edgeCaps.set(e.id, ctx.edgeUpperCaps.get(e.id)!);
          } else {
            edgeCaps.delete(e.id);
          }
        }
      }

      const totalFlow = outs.reduce((acc, e) => acc + (current.edgeFlow.get(e.id) ?? 0), 0);
      if (totalFlow <= EPS) continue;

      // Use the splitter's tracked supply budget so a temporary clamp dip doesn't shrink its water-filling target
      const budget = supplyBudget.get(splitter.id) ?? currentInflow;
      const supplyTarget = Math.max(totalFlow, budget);
      supplyBudget.set(splitter.id, supplyTarget);

      // Compute tentative fair share before detecting newly saturated branches, so stale caps > fairShare
      // never falsely classify an underfed branch as saturated
      let preRemaining = supplyTarget;
      let preUnsatCount = 0;
      for (const e of outs) {
        if (saturatedFlow.has(e.id)) {
          preRemaining -= saturatedFlow.get(e.id)!;
        } else {
          preUnsatCount++;
        }
      }
      const preFairShare = preUnsatCount > 0 ? Math.max(0, preRemaining) / preUnsatCount : 0;

      // Detect branches that saturated strictly below their previous cap
      for (const e of outs) {
        if (saturatedFlow.has(e.id)) continue;
        const flow = current.edgeFlow.get(e.id) ?? 0;
        const prevCap = edgeCaps.get(e.id);
        if (
          prevCap !== undefined &&
          prevCap <= preFairShare + 1e-4 &&
          flow < prevCap - 1e-4
        ) {
          saturatedFlow.set(e.id, flow);
        }
      }

      // Compute water-filling fair share over unsaturated branches
      let remainingSupply = supplyTarget;
      const unsaturated: FlatEdge[] = [];
      for (const e of outs) {
        if (saturatedFlow.has(e.id)) {
          remainingSupply -= saturatedFlow.get(e.id)!;
        } else {
          unsaturated.push(e);
        }
      }

      if (unsaturated.length === 0) continue;
      const fairShare = Math.max(0, remainingSupply) / unsaturated.length;

      // Check if current unsaturated branch flows already match fairShare
      const flows = unsaturated.map((e) => current.edgeFlow.get(e.id) ?? 0);
      const maxDiff = Math.max(...flows) - Math.min(...flows);
      const needsUpdate =
        maxDiff > 1e-4 ||
        unsaturated.some((e) => {
          const prev = edgeCaps.get(e.id);
          return prev !== undefined && Math.abs(prev - fairShare) > 1e-4;
        });

      if (needsUpdate) {
        for (const e of unsaturated) {
          edgeCaps.set(e.id, fairShare);
        }
        for (const dId of downstreamSplitters.get(splitter.id) ?? []) {
          newlyInvalidated.add(dId);
          invalidatedSplitters.add(dId);
        }
        anyChanged = true;
      }
    }

    if (!anyChanged && invalidatedSplitters.size === 0) break;

    const next = solveComponentLp(highs, {
      ...ctx,
      edgeUpperCaps: edgeCaps,
    });
    current = next;
  }

  // Never accept a fairness clamp that reduces total feasible root-splitter throughput (e.g. reconvergent diamond).
  // Use proportional tolerance for micro-scale flows (< 1e-3) so tiny factories aren't degraded by fairness clamping.
  const throughputDropTol = Math.min(1e-3, Math.max(1e-9, initialRootSplitterFlow * 1e-4));
  if (totalRootSplitterFlow(current) < initialRootSplitterFlow - throughputDropTol) {
    return initial;
  }

  return current;
}

/**
 * Computes machine power (min/avg/max consumed and generated MW).
 */
function computeNodePower(
  node: MachineNode,
  utilization: number,
  profile: ModProfile
): {
  consumed: { min: number; avg: number; max: number };
  generated: number;
  sloopOut: number;
  sloopPow: number;
  sloopInserted: number;
} {
  const recipe: ProfileRecipe | undefined = profile.recipes[node.recipeId];
  const machine: ProfileMachine | undefined = recipe
    ? profile.machines[recipe.machineId]
    : undefined;
  if (!recipe || !machine) {
    return {
      consumed: { min: 0, avg: 0, max: 0 },
      generated: 0,
      sloopOut: 1,
      sloopPow: 1,
      sloopInserted: 0,
    };
  }

  const count = getEffectiveMachineCount(node);
  const oc = clampOverclock(node.overclock || 1);
  const { inserted, outputMult, powerMult } = getSloopMultipliers(node, machine);
  // Count physical Somersloops on active machines only (whole physical machines, never ghost/fractional sloops)
  const activeSloopBuildCount =
    count > EPS && utilization > EPS ? Math.max(1, Math.ceil(count - 1e-6)) : 0;

  // Power generators scale linearly with overclock in Satisfactory 1.0+
  const genPerMachine = recipe.powerGeneratedMW ?? machine.powerGeneratedMW ?? 0;
  if (genPerMachine > 0) {
    return {
      consumed: { min: 0, avg: 0, max: 0 },
      generated: genPerMachine * count * oc * utilization,
      sloopOut: 1,
      sloopPow: 1,
      sloopInserted: 0,
    };
  }

  const ocPowMult = Math.pow(oc, OVERCLOCK_POWER_EXPONENT);
  const scale = count * ocPowMult * powerMult;
  const activeDuty = utilization;

  const pMin = recipe.powerMinMW ?? machine.powerMinMW;
  const pMax = recipe.powerMaxMW ?? machine.powerMaxMW;

  if (pMin !== undefined && pMax !== undefined && pMax > 0) {
    const minMW = pMin * scale * activeDuty;
    const maxMW = pMax * scale * (activeDuty > EPS ? 1 : 0);
    const avgMW = ((pMin + pMax) / 2) * scale * activeDuty;
    return {
      consumed: { min: minMW, avg: avgMW, max: maxMW },
      generated: 0,
      sloopOut: outputMult,
      sloopPow: powerMult,
      sloopInserted: inserted * activeSloopBuildCount,
    };
  }

  const baseMW = machine.powerMW || 0;
  const activeMW = baseMW * scale * activeDuty;
  return {
    consumed: { min: activeMW, avg: activeMW, max: activeMW },
    generated: 0,
    sloopOut: outputMult,
    sloopPow: powerMult,
    sloopInserted: inserted * activeSloopBuildCount,
  };
}

/**
 * Full headless deterministic solver pipeline:
 * 1. Sub-Graph Flattening
 * 2. Weak Component Isolation + Tarjan SCC Decomposition
 * 3. HiGHS WASM (float64) Max-Flow LP + Cyclic SCC Deadlock Detection
 * 4. Bounded Iterative Max-Min Splitter Fairness Pass (<= 16 iterations)
 * 5. Deadlock & Bottleneck Diagnostics ("Why Is It Zero?")
 * 6. Rational Snapping (Boundary Only) + Sub-Graph Macro Aggregation + Power/BOM Ledger
 */
export async function solveFactoryGraph(
  graph: FactoryGraph,
  profile: ModProfile,
  options: SolverOptions = {}
): Promise<SolverResult> {
  const t0 = performance.now();
  const highs = await getHighsInstance();
  const maxFairnessIterations = options.maxFairnessIterations ?? 16;

  // 1. Flatten nested Sub-Graphs and always normalize machines (syncing purityCounts -> machineCount
  // even when options.constraints is omitted)
  const flat = flattenFactoryGraph(graph);
  const constraints = options.constraints;
  for (const [id, leaf] of flat.leafNodes.entries()) {
    if (leaf.kind !== 'machine') continue;
    const next = normalizeMachineNode(leaf, constraints);
    if (next !== leaf) flat.leafNodes.set(id, next);
  }
  const allLeafIds = Array.from(flat.leafNodes.keys());

  const inEdgesByNode = new Map<string, FlatEdge[]>();
  const outEdgesByNode = new Map<string, FlatEdge[]>();
  for (const id of allLeafIds) {
    inEdgesByNode.set(id, []);
    outEdgesByNode.set(id, []);
  }
  for (const e of flat.edges) {
    inEdgesByNode.get(e.target)?.push(e);
    outEdgesByNode.get(e.source)?.push(e);
  }

  // 2. Tarjan SCC Decomposition + Weakly Connected Components
  const { sccs, nodeToScc } = computeTarjanSccs(allLeafIds, flat.edges);
  const weakComps = computeWeakComponents(allLeafIds, flat.edges);

  const globalMachineUtil = new Map<string, number>();
  const globalEdgeFlow = new Map<string, number>();
  const deadlocksByScc = new Map<number, DeadlockInfo>();
  let overallStatus: 'optimal' | 'suboptimal' | 'error' = 'optimal';

  // 3 & 4. Solve each weakly connected sub-factory in isolation
  for (const comp of weakComps) {
    const compEdges = comp.edgeIndices.map((idx) => flat.edges[idx]);
    const compNodeSet = new Set(comp.nodeIds);
    const compCyclicSccs = sccs.filter(
      (s) => s.isCyclic && s.nodeIds.length > 0 && compNodeSet.has(s.nodeIds[0])
    );
    const cyclicNodeIds = new Set<string>();
    const unanchoredCycleMachines = new Set<string>();
    const unanchoredCycleEdges = new Set<string>();

    // Pre-pass: zero out unanchored closed cycles with no external sink/power output OR no
    // external supply (e.g. isolated or sink-only Packager <-> Unpackager loops that have zero
    // external input or do zero external work).
    for (const scc of compCyclicSccs) {
      const sccSet = new Set(scc.nodeIds);
      for (const nid of scc.nodeIds) cyclicNodeIds.add(nid);

      const hasExternalSupply =
        compEdges.some((e) => !sccSet.has(e.source) && sccSet.has(e.target)) ||
        scc.nodeIds.some((nid) => {
          const n = flat.leafNodes.get(nid);
          if (n?.kind !== 'machine' || getEffectiveMachineCount(n) <= 0) return false;
          const rec = profile.recipes[n.recipeId];
          return Boolean(rec && rec.inputs.length === 0);
        });

      const hasExternalSink =
        compEdges.some((e) => sccSet.has(e.source) && !sccSet.has(e.target)) ||
        scc.nodeIds.some((nid) => {
          const n = flat.leafNodes.get(nid);
          if (n?.kind !== 'machine') return false;
          const rec = profile.recipes[n.recipeId];
          const mach = rec ? profile.machines[rec.machineId] : undefined;
          const genMW = rec?.powerGeneratedMW ?? mach?.powerGeneratedMW ?? 0;
          return genMW > 0 || (outEdgesByNode.get(nid)?.length ?? 0) === 0;
        });

      if (!hasExternalSink || !hasExternalSupply) {
        for (const nid of scc.nodeIds) {
          if (flat.leafNodes.get(nid)?.kind === 'machine') {
            unanchoredCycleMachines.add(nid);
          }
        }
        for (const ce of compEdges) {
          if (sccSet.has(ce.source) && sccSet.has(ce.target)) {
            unanchoredCycleEdges.add(ce.id);
          }
        }
      }
    }

    let hasAutoScaleCycle = false;
    for (const nid of cyclicNodeIds) {
      const n = flat.leafNodes.get(nid);
      if (n?.kind === 'machine') {
        const rec = profile.recipes[n.recipeId];
        if (isMachineAutoScaled(n, rec, outEdgesByNode.get(nid) ?? [])) {
          hasAutoScaleCycle = true;
          break;
        }
      }
    }

    const baseCtx: ComponentLpContext = {
      nodeIds: comp.nodeIds,
      edges: compEdges,
      leafNodes: flat.leafNodes,
      profile,
      inEdgesByNode,
      outEdgesByNode,
      forcedZeroMachines: unanchoredCycleMachines,
      forcedZeroEdges: unanchoredCycleEdges,
      edgeUpperCaps: new Map(),
      cyclicNodeIds,
      hasAutoScaleCycle,
    };

    // Pass A: Ideal unconstrained LP solve
    let sol = solveComponentLp(highs, baseCtx);
    if (sol.lpStatus !== 'Optimal') {
      overallStatus = 'suboptimal';
    }

    // Check cyclic SCCs in this component for non-priority merger loopback deadlocks
    const forcedZeroMachines = new Set<string>(unanchoredCycleMachines);
    const forcedZeroEdges = new Set<string>(unanchoredCycleEdges);

    for (const scc of compCyclicSccs) {
      const sccSet = new Set(scc.nodeIds);

      for (const nodeId of scc.nodeIds) {
        const node = flat.leafNodes.get(nodeId);
        if (node?.kind !== 'merger') continue; // Priority Mergers explicitly resolve loopback!

        const merger = node as MergerNode;
        const ins = inEdgesByNode.get(merger.id) ?? [];
        const cyclicIns = ins.filter((e) => sccSet.has(e.source));
        const externalIns = ins.filter((e) => !sccSet.has(e.source));

        if (cyclicIns.length === 0 || externalIns.length === 0) continue;

        const totalIdealFlow = ins.reduce((acc, e) => acc + (sol.edgeFlow.get(e.id) ?? 0), 0);
        const cyclicIdealFlow = cyclicIns.reduce(
          (acc, e) => acc + (sol.edgeFlow.get(e.id) ?? 0),
          0
        );
        if (totalIdealFlow <= EPS || cyclicIdealFlow <= EPS) continue;

        // Check if recycled output already has an overflow sink relief path
        const allCyclicRelieved = cyclicIns.every((ce) =>
          hasOverflowEscape(ce.source, ce.itemId, merger.id, flat.leafNodes, outEdgesByNode)
        );
        if (allCyclicRelieved) continue;

        const recycleRatio = cyclicIdealFlow / totalIdealFlow;
        const fairShareLimit = 1 / ins.length; // 0.5 for standard 2-way merger
        const headroom = Math.max(0, totalIdealFlow - cyclicIdealFlow);
        const freshPushRate = externalIns.reduce(
          (acc, e) => acc + estimateUpstreamPushRate(e, flat.leafNodes, inEdgesByNode, profile),
          0
        );

        const exceedsFairShare = recycleRatio > fairShareLimit + 1e-4;
        const freshChokesLoop = freshPushRate > headroom + 1e-4;

        if (exceedsFairShare || freshChokesLoop) {
          const itemId = cyclicIns[0].itemId;
          const itemName = profile.items[itemId]?.name ?? itemId;
          const pct = (recycleRatio * 100).toFixed(1);
          const reason = exceedsFairShare
            ? `Recycled ${itemName} is ${pct}% of merger throughput (> ${(fairShareLimit * 100).toFixed(0)}% non-priority limit). Fresh input chokes recycled drainage and deadlocks the loop.`
            : `Unthrottled fresh ${itemName} supply (${freshPushRate.toFixed(1)}/min) exceeds loop headroom (${headroom.toFixed(1)}/min) on a regular Merger, backing up recycled ${itemName} (${cyclicIdealFlow.toFixed(1)}/min).`;

          deadlocksByScc.set(scc.id, {
            sccId: scc.id,
            mergerId: merger.id,
            itemId,
            cyclicEdges: cyclicIns,
            recycleRatio,
            freshPushRate,
            headroom,
            reason,
          });

          for (const nid of scc.nodeIds) {
            if (flat.leafNodes.get(nid)?.kind === 'machine') {
              forcedZeroMachines.add(nid);
            }
          }
          for (const ce of compEdges) {
            if (sccSet.has(ce.source) && sccSet.has(ce.target)) {
              forcedZeroEdges.add(ce.id);
            }
          }
          break;
        }
      }
    }

    // Re-solve with deadlocked SCCs choked to 0
    if (
      forcedZeroMachines.size > unanchoredCycleMachines.size ||
      forcedZeroEdges.size > unanchoredCycleEdges.size
    ) {
      sol = solveComponentLp(highs, {
        ...baseCtx,
        forcedZeroMachines,
        forcedZeroEdges,
      });
    }

    // Step 4: Bounded Splitter Fairness Pass (<= 16 iterations)
    sol = runSplitterFairnessPass(
      highs,
      {
        ...baseCtx,
        forcedZeroMachines,
        forcedZeroEdges,
      },
      sol,
      maxFairnessIterations
    );

    for (const [k, v] of sol.machineUtil.entries()) globalMachineUtil.set(k, v);
    for (const [k, v] of sol.edgeFlow.entries()) globalEdgeFlow.set(k, v);
  }

  // 5. Diagnostics ("Why Is It Zero?") & Solved Edge/Node Assembly
  const solvedEdges: Record<string, SolvedEdgeState> = {};
  const diagnosticsByEdge: Record<string, EdgeDiagnostic[]> = {};

  // Helper: identify machines blocked by backed-up outputs vs starved inputs
  const machineDiagnosis = new Map<
    string,
    { starvedItems: Set<string>; unconnectedOutputs: Set<string>; backedUpItems: Set<string> }
  >();

  for (const id of allLeafIds) {
    const node = flat.leafNodes.get(id);
    if (node?.kind !== 'machine') continue;
    const util = globalMachineUtil.get(id) ?? 0;
    const recipe = profile.recipes[node.recipeId];
    const machine = recipe ? profile.machines[recipe.machineId] : undefined;
    if (!recipe || !machine || util >= 1 - 1e-4 || getEffectiveMachineCount(node) <= 0) continue;

    const sccId = nodeToScc.get(id);
    if (sccId !== undefined && deadlocksByScc.has(sccId)) continue;

    const starvedItems = new Set<string>();
    const unconnectedOutputs = new Set<string>();
    const backedUpItems = new Set<string>();
    const inEdges = inEdgesByNode.get(id) ?? [];
    const outEdges = outEdgesByNode.get(id) ?? [];
    const outputMult = getEffectiveOutputMult(node, machine);

    // Check inputs: can upstream push enough for 100%?
    for (const inp of aggregateIngredients(recipe.inputs)) {
      const needed = getMachineRate(inp.amount, recipe.durationSec, node, 1);
      const matchingIn = inEdges.filter((e) => e.itemId === inp.itemId);
      const availablePush = matchingIn.reduce(
        (acc, e) => acc + estimateUpstreamPushRate(e, flat.leafNodes, inEdgesByNode, profile),
        0
      );
      if (matchingIn.length === 0 || availablePush < needed - 1e-4) {
        starvedItems.add(inp.itemId);
      }
    }

    // Check outputs: if any output is unconnected (when another output is wired) or downstream is saturated
    const outputItemIds = new Set(recipe.outputs.map((o) => o.itemId));
    const hasConnectedOut = outEdges.some((e) => outputItemIds.has(e.itemId));
    if (hasConnectedOut) {
      for (const out of aggregateIngredients(recipe.outputs)) {
        const produced = getMachineRate(out.amount, recipe.durationSec, node, outputMult);
        const matchingOut = outEdges.filter((e) => e.itemId === out.itemId);
        if (matchingOut.length === 0) {
          unconnectedOutputs.add(out.itemId);
          backedUpItems.add(out.itemId);
        } else {
          // Check if downstream consumers for this output item have max demand < produced
          let downstreamCap = 0;
          let hasUnboundedSink = false;
          for (const oe of matchingOut) {
            const tgt = flat.leafNodes.get(oe.target);
            if (!tgt) continue;
            if (tgt.kind === 'sink') {
              if (tgt.rateCapPerMin !== undefined) downstreamCap += tgt.rateCapPerMin;
              else hasUnboundedSink = true;
            } else if (tgt.kind === 'machine') {
              const tr = profile.recipes[tgt.recipeId];
              const tinAmount = tr
                ? tr.inputs
                    .filter((i) => i.itemId === out.itemId)
                    .reduce((acc, i) => acc + i.amount, 0)
                : 0;
              if (tr && tinAmount > 0) {
                downstreamCap += getMachineRate(tinAmount, tr.durationSec, tgt, 1);
              }
            } else {
              // Splitter/merger: check if it reaches an unbounded sink
              if (hasOverflowEscape(oe.source, out.itemId, '__none__', flat.leafNodes, outEdgesByNode)) {
                hasUnboundedSink = true;
              } else {
                downstreamCap += produced; // conservative
              }
            }
          }
          if (!hasUnboundedSink && downstreamCap < produced - 1e-4) {
            backedUpItems.add(out.itemId);
          }
        }
      }
    }

    machineDiagnosis.set(id, { starvedItems, unconnectedOutputs, backedUpItems });
  }

  // Build SolvedEdgeState + Diagnostics for each flat edge
  for (const edge of flat.edges) {
    const flow = globalEdgeFlow.get(edge.id) ?? 0;
    const capacity = getEdgeCapacity(edge, profile, options);
    const exceedsLogistics = flow > capacity + 1e-4;
    const requiredLines = flow > EPS ? Math.max(1, Math.ceil((flow - 1e-6) / capacity)) : 1;

    // Estimate nominal expected flow on this edge
    let nominal = flow;
    const srcNode = flat.leafNodes.get(edge.source);
    const tgtNode = flat.leafNodes.get(edge.target);
    if (srcNode?.kind === 'machine') {
      const r = profile.recipes[srcNode.recipeId];
      const m = r ? profile.machines[r.machineId] : undefined;
      const oAmt = r
        ? r.outputs
            .filter((x) => x.itemId === edge.itemId)
            .reduce((acc, x) => acc + x.amount, 0)
        : 0;
      if (r && m && oAmt > 0) {
        const outputMult = getEffectiveOutputMult(srcNode, m);
        nominal = getMachineRate(oAmt, r.durationSec, srcNode, outputMult);
      }
    } else if (tgtNode?.kind === 'machine') {
      const r = profile.recipes[tgtNode.recipeId];
      const iAmt = r
        ? r.inputs
            .filter((x) => x.itemId === edge.itemId)
            .reduce((acc, x) => acc + x.amount, 0)
        : 0;
      if (r && iAmt > 0) {
        nominal = getMachineRate(iAmt, r.durationSec, tgtNode, 1);
      }
    } else if (srcNode?.kind === 'source') {
      nominal = srcNode.ratePerMin;
    }

    const diagnostics: EdgeDiagnostic[] = [];
    const itemName = profile.items[edge.itemId]?.name ?? edge.itemId;

    // 1. Check Belt / Pipe throughput exceeded
    if (exceedsLogistics) {
      diagnostics.push({
        code: 'BELT_PIPE_EXCEEDED',
        severity: 'warning',
        message: `Exceeds logistics tier (${snapRational(flow).formatted}/min > ${capacity}/min)`,
        explanation: `Requires ${requiredLines} parallel lines at ${capacity}/min capacity, or upgrade to a higher belt/pipe tier.`,
      });
    }

    // 2. Check Cyclic Deadlock on this edge
    const srcScc = nodeToScc.get(edge.source);
    const tgtScc = nodeToScc.get(edge.target);
    if (srcScc !== undefined && srcScc === tgtScc && deadlocksByScc.has(srcScc)) {
      const dl = deadlocksByScc.get(srcScc)!;
      const primaryRecycledEdge = dl.cyclicEdges[0];
      diagnostics.push({
        code: 'CYCLIC_DEADLOCK',
        severity: 'error',
        sccId: srcScc,
        message: `Cyclic Deadlock on ${itemName} loop`,
        explanation: dl.reason,
        suggestedFix: {
          action: 'INSERT_PRIORITY_MERGER',
          label: 'Insert Priority Merger',
          targetNodeId: dl.mergerId,
          targetEdgeId: primaryRecycledEdge?.id ?? edge.id,
          itemId: dl.itemId,
        },
      });
    } else {
      // 3. Check Backed-Up Byproduct on source machine
      // Prioritize completely unconnected byproducts (zero-flow blockers) over partial downstream caps
      const srcDiag = machineDiagnosis.get(edge.source);
      if (srcDiag && srcDiag.backedUpItems.size > 0) {
        const backedItem =
          srcDiag.unconnectedOutputs.size > 0
            ? Array.from(srcDiag.unconnectedOutputs)[0]
            : srcDiag.backedUpItems.has(edge.itemId)
              ? edge.itemId
              : Array.from(srcDiag.backedUpItems)[0];
        const backedName = profile.items[backedItem]?.name ?? backedItem;
        diagnostics.push({
          code: 'BACKED_UP_BYPRODUCT',
          severity: 'error',
          message: `Backed-up byproduct: ${backedName}`,
          explanation: `Upstream machine cannot run at 100% because ${backedName} output has insufficient downstream consumption or no overflow relief.`,
          suggestedFix: {
            action: 'INSERT_OVERFLOW_SINK',
            label: 'Insert Overflow Sink',
            targetNodeId: edge.source,
            targetEdgeId: edge.id,
            itemId: backedItem,
          },
        });
      }

      // 4. Check Starved Input on target machine
      const tgtDiag = machineDiagnosis.get(edge.target);
      if (tgtDiag && tgtDiag.starvedItems.has(edge.itemId) && flow < nominal - 1e-4) {
        diagnostics.push({
          code: 'STARVED_INPUT',
          severity: 'warning',
          message: `Starved ${itemName} input (${snapRational(flow).formatted} / ${snapRational(nominal).formatted}/min)`,
          explanation: `Downstream machine requires ${snapRational(nominal).formatted}/min of ${itemName}, but upstream only supplies ${snapRational(flow).formatted}/min.`,
        });
      }
    }

    if (diagnostics.length > 0) {
      diagnosticsByEdge[edge.id] = diagnostics;
    }

    solvedEdges[edge.id] = {
      edgeId: edge.id,
      itemId: edge.itemId,
      flowPerMin: flow,
      flowRational: snapRational(flow),
      nominalPerMin: nominal,
      utilization: nominal > EPS ? flow / nominal : 0,
      capacityPerMin: capacity,
      requiredLines,
      exceedsLogistics,
      diagnostics,
    };
  }

  // Build SolvedNodeState for all leaf nodes + Power + Shards + Augmenters + BOM + MachineSummary + FactoryIO
  const solvedNodes: Record<string, SolvedNodeState> = {};
  const bomTotals = new Map<string, number>();
  const machineTotals = new Map<string, { exactCount: number; buildCount: number }>();
  const rawInputTotals = new Map<string, number>();
  const netOutputTotals = new Map<string, number>();
  const missingInputTotals = new Map<string, { missingPerMin: number; nodeIds: Set<string> }>();

  let consumedMinMW = 0;
  let consumedAvgMW = 0;
  let consumedMaxMW = 0;
  let generatedMW = 0;
  let powerBoostPercent = 0;
  let boilerGeneratedMW = 0;
  let totalSomersloops = 0;
  let totalPowerShards = 0;
  let sinkPointsPerMin = 0;

  for (const id of allLeafIds) {
    const node = flat.leafNodes.get(id)!;
    const inEdges = inEdgesByNode.get(id) ?? [];
    const outEdges = outEdgesByNode.get(id) ?? [];

    const inputRates: Record<string, number> = {};
    const outputRates: Record<string, number> = {};
    for (const e of inEdges) {
      const f = globalEdgeFlow.get(e.id) ?? 0;
      inputRates[e.itemId] = (inputRates[e.itemId] ?? 0) + f;
    }
    for (const e of outEdges) {
      const f = globalEdgeFlow.get(e.id) ?? 0;
      outputRates[e.itemId] = (outputRates[e.itemId] ?? 0) + f;
    }

    const sccId = nodeToScc.get(id);

    if (node.kind === 'machine') {
      const rawUtil = globalMachineUtil.get(id) ?? 0;
      const recipe = profile.recipes[node.recipeId];
      const machine = recipe ? profile.machines[recipe.machineId] : undefined;

      // For autoScale machines, effective machineCount scales dynamically by rawUtil and utilization displays as 100% (or 0% if idle)
      const isAutoScaled = isMachineAutoScaled(node, recipe, outEdges);
      const baseCount = getEffectiveMachineCount(node);
      const effectiveNode: MachineNode = isAutoScaled
        ? { ...node, machineCount: Math.max(0, baseCount * rawUtil) }
        : { ...node, machineCount: baseCount };
      const util = isAutoScaled ? (rawUtil > EPS ? 1.0 : 0) : rawUtil;
      const computedMachineCount = isAutoScaled
        ? Math.round(effectiveNode.machineCount * 10000) / 10000
        : undefined;

      const pwr = computeNodePower(effectiveNode, util, profile);

      consumedMinMW += pwr.consumed.min;
      consumedAvgMW += pwr.consumed.avg;
      consumedMaxMW += pwr.consumed.max;
      generatedMW += pwr.generated;
      if (recipe?.powerBoostPercent && util > EPS) {
        powerBoostPercent +=
          recipe.powerBoostPercent * getEffectiveMachineCount(effectiveNode) * util;
      }
      if (machine?.category === 'boiler') {
        boilerGeneratedMW += pwr.generated;
      }
      totalSomersloops += pwr.sloopInserted;

      // Machine summary, Power Shards, and BOM accumulation
      if (machine) {
        const exactCount = getEffectiveMachineCount(effectiveNode);
        const buildQty = exactCount > EPS ? Math.max(1, Math.ceil(exactCount - 1e-6)) : 0;
        const prev = machineTotals.get(machine.id) ?? { exactCount: 0, buildCount: 0 };
        machineTotals.set(machine.id, {
          exactCount: prev.exactCount + exactCount,
          buildCount: prev.buildCount + buildQty,
        });
        totalPowerShards += powerShardsPerMachine(effectiveNode.overclock) * buildQty;
        for (const c of machine.buildCost) {
          bomTotals.set(c.itemId, (bomTotals.get(c.itemId) ?? 0) + c.amount * buildQty);
        }
      }

      // Compute terminal outputs if machine has no connected outputs, and track Factory I/O
      if (recipe && machine && outEdges.length === 0) {
        const outMult = getEffectiveOutputMult(effectiveNode, machine);
        for (const o of recipe.outputs) {
          const r = getMachineRate(o.amount, recipe.durationSec, effectiveNode, outMult) * util;
          outputRates[o.itemId] = (outputRates[o.itemId] ?? 0) + r;
          if (r > EPS) {
            netOutputTotals.set(o.itemId, (netOutputTotals.get(o.itemId) ?? 0) + r);
          }
        }
      }
      // Extraction machines with 0 inputs count as raw factory inputs
      if (recipe && machine && machine.category === 'extraction' && recipe.inputs.length === 0) {
        for (const [itemId, rate] of Object.entries(outputRates)) {
          if (rate > EPS) {
            rawInputTotals.set(itemId, (rawInputTotals.get(itemId) ?? 0) + rate);
          }
        }
      }

      // Track Missing / Unconnected Inputs on fixed machines
      if (recipe && !isAutoScaled) {
        for (const inp of aggregateIngredients(recipe.inputs)) {
          const req = getMachineRate(inp.amount, recipe.durationSec, node, 1);
          const got = inputRates[inp.itemId] ?? 0;
          if (req - got > 1e-3) {
            const entry = missingInputTotals.get(inp.itemId) ?? {
              missingPerMin: 0,
              nodeIds: new Set<string>(),
            };
            entry.missingPerMin += req - got;
            entry.nodeIds.add(id);
            missingInputTotals.set(inp.itemId, entry);
          }
        }
      }

      let status: SolvedNodeState['status'] = 'ok';
      if (sccId !== undefined && deadlocksByScc.has(sccId)) {
        status = 'deadlocked';
      } else if (!isAutoScaled && baseCount <= 0) {
        status = 'idle';
      } else if (!isAutoScaled && util < 1 - 1e-4) {
        const diag = machineDiagnosis.get(id);
        if (diag && diag.backedUpItems.size > 0) status = 'backed_up';
        else if (diag && diag.starvedItems.size > 0) status = 'starved';
        else if (util <= EPS) status = 'idle';
        else status = 'starved';
      } else if (isAutoScaled && rawUtil <= EPS) {
        status = 'idle';
      }

      solvedNodes[id] = {
        nodeId: id,
        utilization: util,
        utilizationRational: snapRational(util),
        effectiveSpeed: getEffectiveMachineCount(effectiveNode) * (effectiveNode.overclock || 1) * util,
        ...(computedMachineCount !== undefined ? { computedMachineCount } : {}),
        somersloopOutputMultiplier: pwr.sloopOut,
        somersloopPowerMultiplier: pwr.sloopPow,
        powerConsumedMW: pwr.consumed,
        powerGeneratedMW: pwr.generated,
        inputRates,
        outputRates,
        status,
        sccId,
      };
    } else if (node.kind === 'sink') {
      const isAwesome = node.sinkMode === 'awesome';
      const explicitMachine = node.machineId ? profile.machines[node.machineId] : undefined;
      const sinkMachine =
        explicitMachine ??
        (isAwesome
          ? (Object.values(profile.machines).find(
              (m) => m.category === 'logistics' && m.logisticsRole === 'sink_awesome'
            ) ??
              Object.values(profile.machines).find(
                (m) => m.category === 'logistics' && m.powerMW > 0
              ))
          : undefined);
      const fallbackAwesomeMW = profile.appliedGameRules?.noPower
        ? 0
        : 30 * (profile.appliedGameRules?.powerCostMultiplier ?? 1);
      const sinkMW = explicitMachine
        ? explicitMachine.powerMW
        : isAwesome
          ? (sinkMachine ? sinkMachine.powerMW : fallbackAwesomeMW)
          : 0;
      const totalIn = Object.values(inputRates).reduce((a, b) => a + b, 0);
      const active = totalIn > EPS;
      if (active && sinkMW > 0) {
        consumedMinMW += sinkMW;
        consumedAvgMW += sinkMW;
        consumedMaxMW += sinkMW;
      }
      if (sinkMachine && (isAwesome || explicitMachine)) {
        const prev = machineTotals.get(sinkMachine.id) ?? { exactCount: 0, buildCount: 0 };
        machineTotals.set(sinkMachine.id, {
          exactCount: prev.exactCount + 1,
          buildCount: prev.buildCount + 1,
        });
        for (const c of sinkMachine.buildCost) {
          bomTotals.set(c.itemId, (bomTotals.get(c.itemId) ?? 0) + c.amount);
        }
      }
      for (const [itemId, rate] of Object.entries(inputRates)) {
        if (rate > EPS) {
          netOutputTotals.set(itemId, (netOutputTotals.get(itemId) ?? 0) + rate);
        }
        if (isAwesome) {
          const item = profile.items[itemId];
          if (item?.form === 'solid') {
            sinkPointsPerMin += rate * (item.sinkPoints ?? 0);
          }
        }
      }

      solvedNodes[id] = {
        nodeId: id,
        utilization: active ? 1 : 0,
        utilizationRational: snapRational(active ? 1 : 0),
        effectiveSpeed: active ? 1 : 0,
        somersloopOutputMultiplier: 1,
        somersloopPowerMultiplier: 1,
        powerConsumedMW: active ? { min: sinkMW, avg: sinkMW, max: sinkMW } : { min: 0, avg: 0, max: 0 },
        powerGeneratedMW: 0,
        inputRates,
        outputRates,
        status: active ? 'ok' : 'idle',
        sccId,
      };
    } else if (node.kind === 'source') {
      const totalOut = Object.values(outputRates).reduce((a, b) => a + b, 0);
      for (const [itemId, rate] of Object.entries(outputRates)) {
        if (rate > EPS) {
          rawInputTotals.set(itemId, (rawInputTotals.get(itemId) ?? 0) + rate);
        }
      }
      const isUnlimitedAuto = Boolean(node.autoSupply && !node.locked);
      const cap = Math.max(EPS, node.ratePerMin || 0);
      const util = isUnlimitedAuto ? (totalOut > EPS ? 1 : 0) : Math.min(1, totalOut / cap);
      solvedNodes[id] = {
        nodeId: id,
        utilization: util,
        utilizationRational: snapRational(util),
        effectiveSpeed: util,
        somersloopOutputMultiplier: 1,
        somersloopPowerMultiplier: 1,
        powerConsumedMW: { min: 0, avg: 0, max: 0 },
        powerGeneratedMW: 0,
        inputRates,
        outputRates,
        status: totalOut > EPS ? 'ok' : 'idle',
        sccId,
      };
    } else {
      // splitter, priority_splitter, rate_splitter, merger, priority_merger
      const totalFlow = Object.values(inputRates).reduce((a, b) => a + b, 0);
      const isDeadlocked = sccId !== undefined && deadlocksByScc.has(sccId);
      if (node.kind === 'rate_splitter' && node.machineId) {
        const rsMachine = profile.machines[node.machineId];
        if (rsMachine) {
          const prev = machineTotals.get(rsMachine.id) ?? { exactCount: 0, buildCount: 0 };
          machineTotals.set(rsMachine.id, {
            exactCount: prev.exactCount + 1,
            buildCount: prev.buildCount + 1,
          });
          for (const c of rsMachine.buildCost) {
            bomTotals.set(c.itemId, (bomTotals.get(c.itemId) ?? 0) + c.amount);
          }
        }
      }
      solvedNodes[id] = {
        nodeId: id,
        utilization: totalFlow > EPS ? 1 : 0,
        utilizationRational: snapRational(totalFlow > EPS ? 1 : 0),
        effectiveSpeed: totalFlow > EPS ? 1 : 0,
        somersloopOutputMultiplier: 1,
        somersloopPowerMultiplier: 1,
        powerConsumedMW: { min: 0, avg: 0, max: 0 },
        powerGeneratedMW: 0,
        inputRates,
        outputRates,
        status: isDeadlocked ? 'deadlocked' : totalFlow > EPS ? 'ok' : 'idle',
        sccId,
      };
    }
  }

  // 6. Aggregate Sub-Graph Macro-Nodes (boundary port rates, total power, health status)
  for (const [sgId, sgNode] of flat.subGraphs.entries()) {
    const descendants = flat.subGraphDescendants.get(sgId) ?? [];
    const inputRates: Record<string, number> = {};
    const outputRates: Record<string, number> = {};

    for (const e of flat.edges) {
      const flow = globalEdgeFlow.get(e.id) ?? 0;
      if (e.entersSubGraphs.some((x) => x.subGraphId === sgId)) {
        inputRates[e.itemId] = (inputRates[e.itemId] ?? 0) + flow;
      }
      if (e.exitsSubGraphs.some((x) => x.subGraphId === sgId)) {
        outputRates[e.itemId] = (outputRates[e.itemId] ?? 0) + flow;
      }
    }

    // If an exposed outputPort has no external belt connected yet, surface the internal terminal rate
    for (const outPort of sgNode.outputPorts) {
      if ((outputRates[outPort.itemId] ?? 0) <= EPS) {
        const internalRate = solvedNodes[outPort.internalNodeId]?.outputRates[outPort.itemId] ?? 0;
        if (internalRate > EPS) {
          outputRates[outPort.itemId] = (outputRates[outPort.itemId] ?? 0) + internalRate;
        }
      }
    }

    let sgMin = 0;
    let sgAvg = 0;
    let sgMax = 0;
    let sgGen = 0;
    let utilSum = 0;
    let machineCount = 0;
    let worstStatus: SolvedNodeState['status'] = 'ok';
    const severityRank: Record<SolvedNodeState['status'], number> = {
      ok: 0,
      idle: 1,
      starved: 2,
      over_capacity: 3,
      backed_up: 4,
      deadlocked: 5,
    };

    for (const leafId of descendants) {
      const st = solvedNodes[leafId];
      if (!st) continue;
      sgMin += st.powerConsumedMW.min;
      sgAvg += st.powerConsumedMW.avg;
      sgMax += st.powerConsumedMW.max;
      sgGen += st.powerGeneratedMW;
      if (flat.leafNodes.get(leafId)?.kind === 'machine') {
        utilSum += st.utilization;
        machineCount++;
      }
      if (severityRank[st.status] > severityRank[worstStatus]) {
        worstStatus = st.status;
      }
    }

    const avgUtil = machineCount > 0 ? utilSum / machineCount : 1;
    solvedNodes[sgId] = {
      nodeId: sgId,
      utilization: avgUtil,
      utilizationRational: snapRational(avgUtil),
      effectiveSpeed: avgUtil,
      somersloopOutputMultiplier: 1,
      somersloopPowerMultiplier: 1,
      powerConsumedMW: { min: sgMin, avg: sgAvg, max: sgMax },
      powerGeneratedMW: sgGen,
      nestedPowerConsumedMW: { min: sgMin, avg: sgAvg, max: sgMax },
      nestedPowerGeneratedMW: sgGen,
      inputRates,
      outputRates,
      status: worstStatus,
    };
  }

  const sccSummaries: SccSummary[] = sccs.map((s) => {
    const dl = deadlocksByScc.get(s.id);
    return {
      id: s.id,
      nodeIds: s.nodeIds,
      isCyclic: s.isCyclic,
      hasDeadlock: Boolean(dl),
      ...(dl ? { recycleRatio: dl.recycleRatio, reason: dl.reason } : {}),
    };
  });

  const boostedGeneratedMW = generatedMW * (1 + powerBoostPercent / 100);
  const power: PowerSummary = {
    consumedMinMW,
    consumedAvgMW,
    consumedMaxMW,
    generatedMW,
    powerBoostPercent,
    boostedGeneratedMW,
    boilerGeneratedMW,
    netAvgMW: boostedGeneratedMW - consumedAvgMW,
    totalSomersloops,
    totalPowerShards,
  };

  const bom: BomEntry[] = Array.from(bomTotals.entries())
    .map(([itemId, amount]) => ({ itemId, amount }))
    .sort((a, b) => b.amount - a.amount);

  const machineSummary: MachineSummaryEntry[] = Array.from(machineTotals.entries())
    .map(([machineId, counts]) => ({
      machineId,
      exactCount: Math.round(counts.exactCount * 100) / 100,
      buildCount: counts.buildCount,
    }))
    .sort((a, b) => b.buildCount - a.buildCount);

  const factoryIO: FactoryIoSummary = {
    inputs: Array.from(rawInputTotals.entries())
      .map(([itemId, ratePerMin]) => ({ itemId, ratePerMin }))
      .sort((a, b) => b.ratePerMin - a.ratePerMin),
    outputs: Array.from(netOutputTotals.entries())
      .map(([itemId, ratePerMin]) => ({ itemId, ratePerMin }))
      .sort((a, b) => b.ratePerMin - a.ratePerMin),
    missingInputs: Array.from(missingInputTotals.entries())
      .map(([itemId, info]) => ({
        itemId,
        missingPerMin: info.missingPerMin,
        nodeIds: Array.from(info.nodeIds),
      }))
      .sort((a, b) => b.missingPerMin - a.missingPerMin),
  };

  return {
    solveTimeMs: performance.now() - t0,
    status: overallStatus,
    nodes: solvedNodes,
    edges: solvedEdges,
    sccs: sccSummaries,
    power,
    bom,
    machineSummary,
    factoryIO,
    sinkPointsPerMin,
    diagnosticsByEdge,
  };
}
