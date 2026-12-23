import dagre from '@dagrejs/dagre';
import {
  type FactoryEdge,
  type FactoryGraph,
  type FactoryNode,
  type MergerNode,
  type RateSplitterNode,
  type SinkNode,
  type SourceNode,
  type SplitterNode,
} from '../types/graph';
import type { ModProfile } from '../types/profile';
import type { PlannerConstraints } from '../types/plannerConstraints';
import type { SolverResult } from '../types/solver';
import { resolveEffectiveMachine } from '../utils/effectiveMachine';
import { planProductionChain } from './planner';

const EPS = 1e-4;
const DEFAULT_SINK_TARGET_RATE = 10;

/**
 * Distinguishes real missing supply from tiny 4-decimal machineCount/rate rounding residuals
 * (e.g. 0.0038x * 120 = 0.456 vs 0.4615) so an already-completed factory never spawns duplicate
 * micro-chains on a second Auto Complete click.
 */
function hasMeaningfulDeficit(
  required: number,
  supplied: number,
  hasIncomingEdge: boolean
): boolean {
  if (!hasIncomingEdge) return required > EPS;
  const diff = required - supplied;
  return diff > Math.max(0.02, required * 0.02);
}

export interface AutoCompleteOptions {
  maxTier: number;
  allowAlternates: boolean;
  constraints?: PlannerConstraints;
  solverResult?: SolverResult | null;
}

export interface AutoCompleteResult {
  graph: FactoryGraph;
  changed: boolean;
  addedNodesCount: number;
  addedEdgesCount: number;
  wiredExistingCount: number;
  addedOverflowSinksCount: number;
  completedItems: Array<{ itemId: string; ratePerMin: number }>;
  message: string;
}

function roundRate(n: number): number {
  return Math.round(n * 10000) / 10000;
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

function isNaturalRawResource(profile: ModProfile, itemId: string): boolean {
  const item = profile.items[itemId];
  if (!item) return false;
  if (item.isRawResource) return true;
  const producers = Object.values(profile.recipes).filter((r) => {
    if (r.outputs.length === 0) return false;
    const m = profile.machines[r.machineId];
    if (!m || m.category === 'power') return false;
    return r.outputs.some((o) => o.itemId === itemId);
  });
  if (producers.length === 0) return true;
  return producers.every(
    (r) => r.inputs.length === 0 && profile.machines[r.machineId]?.category === 'extraction'
  );
}

function isLogisticsNode(node: FactoryNode): boolean {
  return (
    node.kind === 'splitter' ||
    node.kind === 'priority_splitter' ||
    node.kind === 'rate_splitter' ||
    node.kind === 'merger' ||
    node.kind === 'priority_merger'
  );
}

interface ConsumerDeficit {
  consumerNodeId: string;
  consumerHandle: string;
  itemId: string;
  ratePerMin: number;
}

interface ExistingSupplier {
  supplierNodeId: string;
  supplierHandle: string;
  itemId: string;
  availableRate: number;
  kind: 'machine' | 'source';
}

function wouldCreateCycle(
  edges: ReadonlyArray<FactoryEdge>,
  sourceId: string,
  targetId: string
): boolean {
  if (sourceId === targetId) return true;
  const visited = new Set<string>([targetId]);
  const queue: string[] = [targetId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const e of edges) {
      if (e.source === cur) {
        if (e.target === sourceId) return true;
        if (!visited.has(e.target)) {
          visited.add(e.target);
          queue.push(e.target);
        }
      }
    }
  }
  return false;
}

/**
 * Computes demand-aware nominal flow across existing edges in the scope so that already-wired
 * upstream machines (even if currently starved because THEIR upstream isn't built yet!) are
 * credited for the output they will deliver once completed.
 */
function estimateExistingNominalFlow(
  nodes: ReadonlyArray<FactoryNode>,
  edges: ReadonlyArray<FactoryEdge>,
  profile: ModProfile,
  options: AutoCompleteOptions
): {
  machineNominalIn: Map<string, Map<string, number>>;
  machineNominalOut: Map<string, Map<string, number>>;
  sourceNominalOut: Map<string, number>;
  sinkNominalDemand: Map<string, number>;
  edgeNominalFlow: Map<string, number>;
  preferredRecipeByItem: Record<string, string>;
  highestExistingTier: number;
} {
  const nodeById = new Map<string, FactoryNode>();
  const inEdgesByNode = new Map<string, FactoryEdge[]>();
  const outEdgesByNode = new Map<string, FactoryEdge[]>();

  for (const n of nodes) {
    nodeById.set(n.id, n);
    inEdgesByNode.set(n.id, []);
    outEdgesByNode.set(n.id, []);
  }
  for (const e of edges) {
    inEdgesByNode.get(e.target)?.push(e);
    outEdgesByNode.get(e.source)?.push(e);
  }

  const machineNominalIn = new Map<string, Map<string, number>>();
  const machineNominalOut = new Map<string, Map<string, number>>();
  const sourceNominalOut = new Map<string, number>();
  const sinkNominalDemand = new Map<string, number>();
  const preferredRecipeByItem: Record<string, string> = {};
  let highestExistingTier = 0;

  for (const n of nodes) {
    if (n.kind === 'source') {
      const isAuto = Boolean(n.autoSupply && !n.locked);
      sourceNominalOut.set(n.id, isAuto ? Number.POSITIVE_INFINITY : Math.max(0, n.ratePerMin || 0));
    } else if (n.kind === 'sink') {
      if (!n.isOverflowSink && n.itemId) {
        const inMatching = (inEdgesByNode.get(n.id) ?? []).filter((e) => e.itemId === n.itemId);
        if (n.rateCapPerMin !== undefined && n.rateCapPerMin > 0) {
          sinkNominalDemand.set(n.id, n.rateCapPerMin);
        } else if (inMatching.length === 0) {
          sinkNominalDemand.set(n.id, DEFAULT_SINK_TARGET_RATE);
        }
      }
    } else if (n.kind === 'machine') {
      const recipe = profile.recipes[n.recipeId];
      const machine = recipe ? profile.machines[recipe.machineId] : undefined;
      if (!recipe || !machine) continue;

      if (recipe.tier > highestExistingTier) {
        highestExistingTier = recipe.tier;
      }

      // Respect user's recipe choices for non-extractor craftable outputs
      if (recipe.inputs.length > 0 && recipe.outputs.length > 0) {
        const primaryOut = recipe.outputs[0].itemId;
        if (!preferredRecipeByItem[primaryOut]) {
          preferredRecipeByItem[primaryOut] = recipe.id;
        }
      }

      const eff = resolveEffectiveMachine(n, profile, options.constraints);
      if (!eff) continue;
      const oc = eff.clock;
      let count = Math.max(0, eff.machineCount || 1);
      if (n.autoScale) {
        const solvedCount = options.solverResult?.nodes[n.id]?.computedMachineCount;
        count = solvedCount && solvedCount > EPS ? solvedCount : Math.max(1, eff.machineCount || 1);
      }
      const outputMult = eff.outputMult;

      const inMap = new Map<string, number>();
      for (const inp of aggregateIngredients(recipe.inputs)) {
        inMap.set(inp.itemId, (inp.amount / recipe.durationSec) * 60 * count * oc);
      }
      const outMap = new Map<string, number>();
      for (const out of aggregateIngredients(recipe.outputs)) {
        outMap.set(out.itemId, (out.amount / recipe.durationSec) * 60 * count * oc * outputMult);
      }

      machineNominalIn.set(n.id, inMap);
      machineNominalOut.set(n.id, outMap);
    }
  }

  // Backward pass: estimate downstream demand per (nodeId, itemId) so splitters distribute accurately
  const nodeDemand = new Map<string, Map<string, number>>();
  const getNodeDemand = (nodeId: string, itemId: string): number =>
    nodeDemand.get(nodeId)?.get(itemId) ?? 0;
  const setNodeDemand = (nodeId: string, itemId: string, val: number) => {
    if (!nodeDemand.has(nodeId)) nodeDemand.set(nodeId, new Map());
    nodeDemand.get(nodeId)!.set(itemId, val);
  };

  for (const n of nodes) {
    if (n.kind === 'machine') {
      const inMap = machineNominalIn.get(n.id);
      if (inMap) {
        for (const [itemId, rate] of inMap) setNodeDemand(n.id, itemId, rate);
      }
    } else if (n.kind === 'sink' && n.itemId) {
      const cap = sinkNominalDemand.get(n.id);
      setNodeDemand(n.id, n.itemId, cap !== undefined ? cap : Number.POSITIVE_INFINITY);
    }
  }

  const maxIters = Math.min(32, Math.max(8, nodes.length + 2));
  for (let iter = 0; iter < maxIters; iter++) {
    let changed = false;
    for (const n of nodes) {
      if (!isLogisticsNode(n)) continue;
      const outs = outEdgesByNode.get(n.id) ?? [];
      const itemSums = new Map<string, number>();
      for (const e of outs) {
        let d = getNodeDemand(e.target, e.itemId);
        if (e.rateLimitPerMin !== undefined && Number.isFinite(e.rateLimitPerMin)) {
          d = Math.min(d, Math.max(0, e.rateLimitPerMin));
        }
        itemSums.set(e.itemId, (itemSums.get(e.itemId) ?? 0) + d);
      }
      for (const [itemId, sum] of itemSums) {
        const prev = getNodeDemand(n.id, itemId);
        if (Math.abs(prev - sum) > EPS && !(prev === Number.POSITIVE_INFINITY && sum === Number.POSITIVE_INFINITY)) {
          setNodeDemand(n.id, itemId, sum);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Forward pass: propagate nominal supply across existing edges
  const edgeNominalFlow = new Map<string, number>();
  for (const e of edges) edgeNominalFlow.set(e.id, 0);

  const distributeSupply = (
    totalSupply: number,
    outEdges: FactoryEdge[],
    sourceNode: FactoryNode
  ): boolean => {
    if (outEdges.length === 0) return false;

    const caps = outEdges.map((e, idx) => {
      let cap = getNodeDemand(e.target, e.itemId);
      if (cap <= 0) cap = Number.POSITIVE_INFINITY;
      if (e.rateLimitPerMin !== undefined && Number.isFinite(e.rateLimitPerMin)) {
        cap = Math.min(cap, Math.max(0, e.rateLimitPerMin));
      }
      if (sourceNode.kind === 'rate_splitter') {
        const rs = sourceNode as RateSplitterNode;
        const portIdx =
          e.sourceHandle === 'out-0'
            ? 0
            : e.sourceHandle === 'out-1'
              ? 1
              : e.sourceHandle === 'out-2'
                ? 2
                : Math.min(2, idx);
        const lim = rs.outputLimits?.[portIdx];
        if (lim !== null && lim !== undefined && Number.isFinite(lim)) {
          cap = Math.min(cap, Math.max(0, lim));
        }
      }
      return cap;
    });

    const allocated = new Array<number>(outEdges.length).fill(0);
    if (!Number.isFinite(totalSupply)) {
      for (let i = 0; i < outEdges.length; i++) {
        allocated[i] = Number.isFinite(caps[i]) ? caps[i] : 1e9;
      }
    } else {
      // Water-filling allocation: fill capped branches up to their demand, splitting excess evenly
      let remaining = Math.max(0, totalSupply);
      const active = new Set<number>(outEdges.map((_, i) => i));
      while (remaining > 1e-6 && active.size > 0) {
        const share = remaining / active.size;
        let cappedAny = false;
        for (const i of Array.from(active)) {
          const room = caps[i] - allocated[i];
          if (room <= share + 1e-9) {
            allocated[i] += Math.max(0, room);
            remaining -= Math.max(0, room);
            active.delete(i);
            cappedAny = true;
          }
        }
        if (!cappedAny) {
          for (const i of active) {
            allocated[i] += share;
          }
          remaining = 0;
        }
      }
    }

    let changed = false;
    for (let i = 0; i < outEdges.length; i++) {
      const prev = edgeNominalFlow.get(outEdges[i].id) ?? 0;
      if (Math.abs(prev - allocated[i]) > EPS) {
        edgeNominalFlow.set(outEdges[i].id, allocated[i]);
        changed = true;
      }
    }
    return changed;
  };

  for (let iter = 0; iter < maxIters; iter++) {
    let changed = false;
    for (const n of nodes) {
      const outs = outEdgesByNode.get(n.id) ?? [];
      if (outs.length === 0) continue;

      if (n.kind === 'source') {
        const supply = sourceNominalOut.get(n.id) ?? 0;
        const matching = outs.filter((e) => e.itemId === n.itemId);
        if (distributeSupply(supply, matching, n)) changed = true;
      } else if (n.kind === 'machine') {
        const outMap = machineNominalOut.get(n.id);
        if (!outMap) continue;
        for (const [itemId, supply] of outMap) {
          const matching = outs.filter((e) => e.itemId === itemId);
          if (distributeSupply(supply, matching, n)) changed = true;
        }
      } else if (isLogisticsNode(n)) {
        const ins = inEdgesByNode.get(n.id) ?? [];
        const items = new Set<string>();
        for (const e of ins) items.add(e.itemId);
        for (const itemId of items) {
          const totalIn = ins
            .filter((e) => e.itemId === itemId)
            .reduce((acc, e) => acc + (edgeNominalFlow.get(e.id) ?? 0), 0);
          const matching = outs.filter((e) => e.itemId === itemId);
          if (distributeSupply(totalIn, matching, n)) changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return {
    machineNominalIn,
    machineNominalOut,
    sourceNominalOut,
    sinkNominalDemand,
    edgeNominalFlow,
    preferredRecipeByItem,
    highestExistingTier,
  };
}

/**
 * Auto-completes a partially built factory scope:
 * 1. Connects matching unused output surpluses from existing machines/sources to unfed inputs.
 * 2. Plans all remaining missing intermediate & raw production chains in a single optimal HiGHS pass
 *    (respecting user's existing machines, recipe choices, tier, alternates, and constraints).
 * 3. Reuses existing unused SourceNodes on the canvas where possible instead of duplicating them.
 * 4. Inserts Splitters/Mergers cleanly when fanning out or topping up partially-fed ports.
 * 5. Attaches Overflow Sinks to any unconnected byproducts on active multi-output machines.
 * 6. Preserves all existing node positions and lays out newly added upstream chains neatly to the left.
 */
export async function autoCompleteFactoryScope(
  profile: ModProfile,
  scope: FactoryGraph,
  options: AutoCompleteOptions
): Promise<AutoCompleteResult> {
  const hasAnyTargetableNode = scope.nodes.some(
    (n) => n.kind === 'machine' || (n.kind === 'sink' && !n.isOverflowSink && Boolean(n.itemId))
  );
  if (!hasAnyTargetableNode) {
    return {
      graph: scope,
      changed: false,
      addedNodesCount: 0,
      addedEdgesCount: 0,
      wiredExistingCount: 0,
      addedOverflowSinksCount: 0,
      completedItems: [],
      message: 'Add a machine or target sink first — or use Auto-Expand to build from scratch.',
    };
  }

  // Deep-enough clone of arrays/objects we may mutate
  const nodes: FactoryNode[] = scope.nodes.map((n) => ({
    ...n,
    position: { ...n.position },
  }));
  const edges: FactoryEdge[] = scope.edges.map((e) => ({ ...e }));

  const usedNodeIds = new Set<string>(nodes.map((n) => n.id));
  const usedEdgeIds = new Set<string>(edges.map((e) => e.id));
  let seq = 1;
  const nextNodeId = (prefix: string): string => {
    let id = `ac_${prefix}_${seq++}`;
    while (usedNodeIds.has(id)) id = `ac_${prefix}_${seq++}`;
    usedNodeIds.add(id);
    return id;
  };
  const nextEdgeId = (): string => {
    let id = `ac_e_${seq++}`;
    while (usedEdgeIds.has(id)) id = `ac_e_${seq++}`;
    usedEdgeIds.add(id);
    return id;
  };

  const originalNodeIds = new Set<string>(nodes.map((n) => n.id));
  const originalEdgeCount = edges.length;
  const upstreamNewNodeIds = new Set<string>();
  const bridgeNewNodeIds = new Set<string>();
  const overflowNewNodeIds = new Set<string>();

  const nodeMap = () => new Map(nodes.map((n) => [n.id, n]));

  /**
   * Allocates an outgoing port from `(sourceNodeId, sourceHandle)` for `itemId`.
   * If that port already has an outgoing edge, inserts or reuses a 3-way Splitter so no port
   * ever gets double-stacked directly on a machine/source handle.
   */
  const allocateOutgoingPort = (
    sourceNodeId: string,
    sourceHandle: string | undefined,
    itemId: string,
    markAsUpstream: boolean
  ): { nodeId: string; handle: string } => {
    const existingOut = edges.filter(
      (e) =>
        e.source === sourceNodeId &&
        (sourceHandle ? e.sourceHandle === sourceHandle || (!e.sourceHandle && e.itemId === itemId) : e.itemId === itemId)
    );
    if (existingOut.length === 0) {
      return { nodeId: sourceNodeId, handle: sourceHandle ?? `out-${itemId}` };
    }

    const byId = nodeMap();
    // If single outgoing edge already feeds a plain Splitter for this item, reuse a free port on it (or cascade!)
    if (existingOut.length === 1) {
      const targetNode = byId.get(existingOut[0].target);
      if (targetNode && targetNode.kind === 'splitter' && (!targetNode.itemId || targetNode.itemId === itemId)) {
        // Walk splitter chain to find a splitter with < 3 outgoing edges
        let curSpId = targetNode.id;
        for (let guard = 0; guard < 16; guard++) {
          const spOuts = edges.filter((e) => e.source === curSpId);
          const usedHandles = new Set(spOuts.map((e) => e.sourceHandle));
          for (const h of ['out-0', 'out-1', 'out-2']) {
            if (!usedHandles.has(h)) {
              return { nodeId: curSpId, handle: h };
            }
          }
          // All 3 ports full: cascade off out-2 by inserting a new splitter
          const out2Edge = spOuts.find((e) => e.sourceHandle === 'out-2') ?? spOuts[spOuts.length - 1];
          const nextTarget = byId.get(out2Edge.target);
          if (nextTarget && nextTarget.kind === 'splitter') {
            curSpId = nextTarget.id;
            continue;
          }
          const newSpId = nextNodeId('sp');
          const spPos = byId.get(curSpId)?.position ?? { x: 0, y: 0 };
          const newSp: SplitterNode = {
            id: newSpId,
            kind: 'splitter',
            position: { x: spPos.x + 120, y: spPos.y + 80 },
            label: 'Splitter',
            itemId,
          };
          nodes.push(newSp);
          if (markAsUpstream) upstreamNewNodeIds.add(newSpId);
          else bridgeNewNodeIds.add(newSpId);

          // Move old out-2 edge to newSp out-0
          out2Edge.source = newSpId;
          out2Edge.sourceHandle = 'out-0';
          edges.push({
            id: nextEdgeId(),
            source: curSpId,
            sourceHandle: 'out-2',
            target: newSpId,
            targetHandle: 'in-0',
            itemId,
          });
          return { nodeId: newSpId, handle: 'out-1' };
        }
      }
    }

    // Insert a fresh Splitter right after sourceNodeId and rewire existing outgoing edge(s) through it
    const spId = nextNodeId('sp');
    const srcPos = byId.get(sourceNodeId)?.position ?? { x: 0, y: 0 };
    const sp: SplitterNode = {
      id: spId,
      kind: 'splitter',
      position: { x: srcPos.x + 220, y: srcPos.y },
      label: 'Splitter',
      itemId,
    };
    nodes.push(sp);
    if (markAsUpstream) upstreamNewNodeIds.add(spId);
    else bridgeNewNodeIds.add(spId);

    // Move first existing edge onto sp out-0 (and second onto out-1 if somehow multiple existed)
    existingOut.slice(0, 2).forEach((e, idx) => {
      e.source = spId;
      e.sourceHandle = `out-${idx}`;
    });
    edges.push({
      id: nextEdgeId(),
      source: sourceNodeId,
      sourceHandle: sourceHandle ?? `out-${itemId}`,
      target: spId,
      targetHandle: 'in-0',
      itemId,
    });

    return {
      nodeId: spId,
      handle: existingOut.length === 1 ? 'out-1' : 'out-2',
    };
  };

  /**
   * Allocates an incoming port into `(consumerNodeId, consumerHandle)` for `itemId`.
   * If that port already has an incoming edge (partial supply), inserts or reuses a 3-way Merger.
   */
  const allocateIncomingPort = (
    consumerNodeId: string,
    consumerHandle: string,
    itemId: string,
    markAsUpstream: boolean
  ): { nodeId: string; handle: string } => {
    const existingIn = edges.filter(
      (e) =>
        e.target === consumerNodeId &&
        (e.targetHandle === consumerHandle || (!e.targetHandle && e.itemId === itemId))
    );
    if (existingIn.length === 0) {
      return { nodeId: consumerNodeId, handle: consumerHandle };
    }

    const byId = nodeMap();
    if (existingIn.length === 1) {
      const srcNode = byId.get(existingIn[0].source);
      if (srcNode && srcNode.kind === 'merger' && (!srcNode.itemId || srcNode.itemId === itemId)) {
        let curMgId = srcNode.id;
        for (let guard = 0; guard < 16; guard++) {
          const mgIns = edges.filter((e) => e.target === curMgId);
          const usedHandles = new Set(mgIns.map((e) => e.targetHandle));
          for (const h of ['in-0', 'in-1', 'in-2']) {
            if (!usedHandles.has(h)) {
              return { nodeId: curMgId, handle: h };
            }
          }
          const in2Edge = mgIns.find((e) => e.targetHandle === 'in-2') ?? mgIns[mgIns.length - 1];
          const prevSrc = byId.get(in2Edge.source);
          if (prevSrc && prevSrc.kind === 'merger') {
            curMgId = prevSrc.id;
            continue;
          }
          const newMgId = nextNodeId('mg');
          const mgPos = byId.get(curMgId)?.position ?? { x: 0, y: 0 };
          const newMg: MergerNode = {
            id: newMgId,
            kind: 'merger',
            position: { x: mgPos.x - 140, y: mgPos.y + 80 },
            label: 'Merger',
            itemId,
          };
          nodes.push(newMg);
          if (markAsUpstream) upstreamNewNodeIds.add(newMgId);
          else bridgeNewNodeIds.add(newMgId);

          in2Edge.target = newMgId;
          in2Edge.targetHandle = 'in-0';
          edges.push({
            id: nextEdgeId(),
            source: newMgId,
            sourceHandle: 'out-0',
            target: curMgId,
            targetHandle: 'in-2',
            itemId,
          });
          return { nodeId: newMgId, handle: 'in-1' };
        }
      }
    }

    // Insert a fresh Merger right before consumerNodeId and rewire existing incoming edge(s) into it
    const mgId = nextNodeId('mg');
    const conPos = byId.get(consumerNodeId)?.position ?? { x: 0, y: 0 };
    const mg: MergerNode = {
      id: mgId,
      kind: 'merger',
      position: { x: conPos.x - 180, y: conPos.y },
      label: 'Merger',
      itemId,
    };
    nodes.push(mg);
    if (markAsUpstream) upstreamNewNodeIds.add(mgId);
    else bridgeNewNodeIds.add(mgId);

    existingIn.slice(0, 2).forEach((e, idx) => {
      e.target = mgId;
      e.targetHandle = `in-${idx}`;
    });
    edges.push({
      id: nextEdgeId(),
      source: mgId,
      sourceHandle: 'out-0',
      target: consumerNodeId,
      targetHandle: consumerHandle,
      itemId,
    });

    return {
      nodeId: mgId,
      handle: existingIn.length === 1 ? 'in-1' : 'in-2',
    };
  };

  const connectFeedToConsumer = (
    feedNodeId: string,
    feedHandle: string | undefined,
    consumerNodeId: string,
    consumerHandle: string,
    itemId: string,
    markHelpersAsUpstream: boolean
  ) => {
    const outPort = allocateOutgoingPort(feedNodeId, feedHandle, itemId, markHelpersAsUpstream);
    const inPort = allocateIncomingPort(consumerNodeId, consumerHandle, itemId, markHelpersAsUpstream);
    edges.push({
      id: nextEdgeId(),
      source: outPort.nodeId,
      sourceHandle: outPort.handle,
      target: inPort.nodeId,
      targetHandle: inPort.handle,
      itemId,
    });
  };

  // 1. Estimate nominal capacity & existing edge flows
  const analysis = estimateExistingNominalFlow(nodes, edges, profile, options);

  // 2. Collect unmet consumer deficits and unused existing output surpluses
  const deficits: ConsumerDeficit[] = [];
  const existingSuppliers: ExistingSupplier[] = [];

  for (const n of nodes) {
    if (n.kind === 'machine') {
      const inMap = analysis.machineNominalIn.get(n.id);
      if (inMap) {
        for (const [itemId, reqRate] of inMap) {
          const incoming = edges.filter((e) => e.target === n.id && e.itemId === itemId);
          const supplied = incoming.reduce((acc, e) => acc + (analysis.edgeNominalFlow.get(e.id) ?? 0), 0);
          const deficit = reqRate - supplied;
          if (hasMeaningfulDeficit(reqRate, supplied, incoming.length > 0)) {
            deficits.push({
              consumerNodeId: n.id,
              consumerHandle: `in-${itemId}`,
              itemId,
              ratePerMin: deficit,
            });
          }
        }
      }

      const outMap = analysis.machineNominalOut.get(n.id);
      if (outMap) {
        for (const [itemId, nomOut] of outMap) {
          const used = edges
            .filter((e) => e.source === n.id && e.itemId === itemId)
            .reduce((acc, e) => acc + (analysis.edgeNominalFlow.get(e.id) ?? 0), 0);
          const surplus = nomOut - used;
          if (surplus > EPS) {
            existingSuppliers.push({
              supplierNodeId: n.id,
              supplierHandle: `out-${itemId}`,
              itemId,
              availableRate: surplus,
              kind: 'machine',
            });
          }
        }
      }
    } else if (n.kind === 'source') {
      const nomOut = analysis.sourceNominalOut.get(n.id) ?? 0;
      const used = edges
        .filter((e) => e.source === n.id && e.itemId === n.itemId)
        .reduce((acc, e) => acc + (analysis.edgeNominalFlow.get(e.id) ?? 0), 0);
      const surplus = Number.isFinite(nomOut) ? Math.max(0, nomOut - used) : Number.POSITIVE_INFINITY;
      if (surplus > EPS) {
        existingSuppliers.push({
          supplierNodeId: n.id,
          supplierHandle: 'out-source',
          itemId: n.itemId,
          availableRate: surplus,
          kind: 'source',
        });
      }
    } else if (n.kind === 'sink' && !n.isOverflowSink && n.itemId) {
      const demand = analysis.sinkNominalDemand.get(n.id);
      if (demand !== undefined && demand > EPS) {
        const incoming = edges.filter((e) => e.target === n.id && e.itemId === n.itemId);
        const supplied = incoming.reduce((acc, e) => acc + (analysis.edgeNominalFlow.get(e.id) ?? 0), 0);
        const deficit = demand - supplied;
        if (hasMeaningfulDeficit(demand, supplied, incoming.length > 0)) {
          deficits.push({
            consumerNodeId: n.id,
            consumerHandle: 'in-sink',
            itemId: n.itemId,
            ratePerMin: deficit,
          });
        }
      }
    }
  }

  // 3. Phase 1: Wire existing unused suppliers (machines first, then sources) directly to matching deficits
  existingSuppliers.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'machine' ? -1 : 1));
  let wiredExistingCount = 0;

  for (const def of deficits) {
    if (def.ratePerMin <= EPS) continue;
    for (const sup of existingSuppliers) {
      if (def.ratePerMin <= EPS) break;
      if (sup.itemId !== def.itemId || sup.availableRate <= EPS) continue;
      if (wouldCreateCycle(edges, sup.supplierNodeId, def.consumerNodeId)) continue;

      const transfer = Math.min(sup.availableRate, def.ratePerMin);
      connectFeedToConsumer(
        sup.supplierNodeId,
        sup.supplierHandle,
        def.consumerNodeId,
        def.consumerHandle,
        def.itemId,
        false
      );
      if (Number.isFinite(sup.availableRate)) {
        sup.availableRate -= transfer;
      }
      def.ratePerMin -= transfer;
      wiredExistingCount++;
    }
  }

  // 4. Phase 2: Separate direct natural raw resource deficits from craftable intermediate deficits.
  // Craftable deficits are solved together in ONE optimal HiGHS multi-target pass; direct raw
  // deficits reuse existing/planned SourceNodes of the same resource (or spawn one clean SourceNode).
  const remainingDeficits = deficits.filter((d) => d.ratePerMin > EPS);
  const craftableTotals = new Map<string, number>();
  const craftableDeficitsByItem = new Map<string, ConsumerDeficit[]>();
  const rawDeficitsByItem = new Map<string, ConsumerDeficit[]>();

  for (const def of remainingDeficits) {
    if (isNaturalRawResource(profile, def.itemId)) {
      if (!rawDeficitsByItem.has(def.itemId)) rawDeficitsByItem.set(def.itemId, []);
      rawDeficitsByItem.get(def.itemId)!.push(def);
    } else {
      craftableTotals.set(def.itemId, (craftableTotals.get(def.itemId) ?? 0) + def.ratePerMin);
      if (!craftableDeficitsByItem.has(def.itemId)) craftableDeficitsByItem.set(def.itemId, []);
      craftableDeficitsByItem.get(def.itemId)!.push(def);
    }
  }

  const completedItems: Array<{ itemId: string; ratePerMin: number }> = [];
  const plannedSourceByItem = new Map<string, SourceNode>();

  if (craftableTotals.size > 0) {
    const targetOutputs = Array.from(craftableTotals.entries(), ([itemId, ratePerMin]) => ({
      itemId,
      ratePerMin: roundRate(ratePerMin),
    }));
    const targetItemSet = new Set(targetOutputs.map((t) => t.itemId));
    const effectiveMaxTier = Math.max(options.maxTier, analysis.highestExistingTier);

    const plan = await planProductionChain(profile, {
      targetItemId: targetOutputs[0].itemId,
      targetRatePerMin: targetOutputs[0].ratePerMin,
      targetOutputs,
      maxTier: effectiveMaxTier,
      allowAlternates: options.allowAlternates,
      preferredRecipeByItem: analysis.preferredRecipeByItem,
      constraints: options.constraints,
    });

    for (const t of plan.summary.targetOutputs) {
      completedItems.push({ itemId: t.itemId, ratePerMin: t.ratePerMin });
    }

    // Remap all IDs in the planned graph so they are guaranteed unique in this scope
    const idMap = new Map<string, string>();
    const remappedNodes: FactoryNode[] = plan.graph.nodes.map((n) => {
      const prefix =
        n.kind === 'machine'
          ? 'm'
          : n.kind === 'source'
            ? 'src'
            : n.kind === 'sink'
              ? 'sk'
              : n.kind === 'splitter'
                ? 'sp'
                : n.kind === 'merger'
                  ? 'mg'
                  : 'lg';
      const freshId = nextNodeId(prefix);
      idMap.set(n.id, freshId);
      return { ...n, id: freshId, position: { ...n.position } };
    });

    const edgeIdMap = new Map<string, string>();
    const remappedEdges: FactoryEdge[] = plan.graph.edges.map((e) => {
      const freshId = nextEdgeId();
      edgeIdMap.set(e.id, freshId);
      return {
        ...e,
        id: freshId,
        source: idMap.get(e.source) ?? e.source,
        target: idMap.get(e.target) ?? e.target,
      };
    });

    // Update any priorityEdgeId references on priority mergers/splitters
    for (const n of remappedNodes) {
      if ((n.kind === 'priority_merger' || n.kind === 'priority_splitter') && n.priorityEdgeId) {
        n.priorityEdgeId = edgeIdMap.get(n.priorityEdgeId) ?? n.priorityEdgeId;
      }
    }

    // Strip temporary `Target:` SinkNodes created by planProductionChain and record their feed sources
    const strippedTargetSinkIds = new Set<string>();
    const plannedFeedByItem = new Map<string, { nodeId: string; handle?: string }>();

    for (const n of remappedNodes) {
      if (
        n.kind === 'sink' &&
        !n.isOverflowSink &&
        n.itemId &&
        targetItemSet.has(n.itemId) &&
        n.label?.startsWith('Target:')
      ) {
        strippedTargetSinkIds.add(n.id);
        const incoming = remappedEdges.find((e) => e.target === n.id);
        if (incoming) {
          plannedFeedByItem.set(n.itemId, {
            nodeId: incoming.source,
            handle: incoming.sourceHandle,
          });
        }
      }
    }

    const keptPlanNodes = remappedNodes.filter((n) => !strippedTargetSinkIds.has(n.id));
    const keptPlanEdges = remappedEdges.filter(
      (e) => !strippedTargetSinkIds.has(e.target) && !strippedTargetSinkIds.has(e.source)
    );

    // Reuse existing unused SourceNodes on the canvas when they can fully cover a planned SourceNode
    const replacedPlanSourceIds = new Set<string>();
    const existingSourcePool = existingSuppliers.filter((s) => s.kind === 'source' && s.availableRate > EPS);
    const pendingRewiresFromExistingSource: Array<{
      existingSourceId: string;
      existingSourceHandle: string;
      targetNodeId: string;
      targetHandle: string;
      itemId: string;
    }> = [];

    for (const n of keptPlanNodes) {
      if (n.kind !== 'source') continue;
      const match = existingSourcePool.find(
        (s) => s.itemId === n.itemId && s.availableRate >= n.ratePerMin - EPS
      );
      if (!match) continue;

      replacedPlanSourceIds.add(n.id);
      if (Number.isFinite(match.availableRate)) {
        match.availableRate -= n.ratePerMin;
      }

      // If this planned SourceNode was a direct feed for a target item, point plannedFeedByItem to the existing source
      for (const [itemId, feed] of plannedFeedByItem) {
        if (feed.nodeId === n.id) {
          plannedFeedByItem.set(itemId, {
            nodeId: match.supplierNodeId,
            handle: match.supplierHandle,
          });
        }
      }

      // Collect outgoing edges from this replaced planned source to rewire after kept nodes are added
      for (const e of keptPlanEdges) {
        if (e.source === n.id) {
          pendingRewiresFromExistingSource.push({
            existingSourceId: match.supplierNodeId,
            existingSourceHandle: match.supplierHandle,
            targetNodeId: e.target,
            targetHandle: e.targetHandle ?? `in-${e.itemId}`,
            itemId: e.itemId,
          });
        }
      }
    }

    const finalPlanNodes = keptPlanNodes.filter((n) => !replacedPlanSourceIds.has(n.id));
    const finalPlanEdges = keptPlanEdges.filter((e) => !replacedPlanSourceIds.has(e.source));

    for (const n of finalPlanNodes) {
      nodes.push(n);
      upstreamNewNodeIds.add(n.id);
      if (n.kind === 'source' && !plannedSourceByItem.has(n.itemId)) {
        plannedSourceByItem.set(n.itemId, n);
      }
    }
    for (const e of finalPlanEdges) {
      edges.push(e);
    }

    // Rewire any edges whose planned source was swapped for an existing SourceNode
    for (const rw of pendingRewiresFromExistingSource) {
      connectFeedToConsumer(
        rw.existingSourceId,
        rw.existingSourceHandle,
        rw.targetNodeId,
        rw.targetHandle,
        rw.itemId,
        true
      );
    }

    // Connect each planned item's feed into every remaining consumer deficit for that item
    for (const [itemId, itemDeficits] of craftableDeficitsByItem) {
      const feed = plannedFeedByItem.get(itemId);
      if (!feed) continue;
      for (const def of itemDeficits) {
        connectFeedToConsumer(
          feed.nodeId,
          feed.handle,
          def.consumerNodeId,
          def.consumerHandle,
          itemId,
          true
        );
      }
    }
  }

  // 4b. Wire any direct natural raw resource deficits (e.g., existing Smelter needing Iron Ore).
  // Consolidate into a newly planned SourceNode of the same resource when present, or spawn one clean SourceNode.
  for (const [itemId, itemDeficits] of rawDeficitsByItem) {
    const totalRawNeed = roundRate(itemDeficits.reduce((acc, d) => acc + d.ratePerMin, 0));
    if (totalRawNeed <= EPS) continue;

    completedItems.push({ itemId, ratePerMin: totalRawNeed });

    let srcNode = plannedSourceByItem.get(itemId);
    if (srcNode) {
      srcNode.ratePerMin = roundRate(srcNode.ratePerMin + totalRawNeed);
    } else {
      const srcId = nextNodeId('src');
      srcNode = {
        id: srcId,
        kind: 'source',
        position: { x: 0, y: 0 },
        itemId,
        ratePerMin: totalRawNeed,
      };
      nodes.push(srcNode);
      upstreamNewNodeIds.add(srcId);
      plannedSourceByItem.set(itemId, srcNode);
    }

    for (const def of itemDeficits) {
      connectFeedToConsumer(
        srcNode.id,
        'out-source',
        def.consumerNodeId,
        def.consumerHandle,
        itemId,
        true
      );
    }
  }

  // 5. Phase 3: Attach Overflow Sinks for unconnected byproducts on active multi-output machines
  // (Remember: in Satisfactory Forge's Flow Simulator, once ANY output of a multi-output machine
  // is connected, EVERY output must be connected or the unconsumed byproduct stalls the machine!)
  let addedOverflowSinksCount = 0;
  for (const n of [...nodes]) {
    if (n.kind !== 'machine') continue;
    const recipe = profile.recipes[n.recipeId];
    if (!recipe || recipe.outputs.length < 2) continue;

    const outputs = aggregateIngredients(recipe.outputs);
    const connectedOutputItems = new Set<string>();
    for (const e of edges) {
      if (e.source === n.id) connectedOutputItems.add(e.itemId);
    }
    if (connectedOutputItems.size === 0) continue;

    let offsetIndex = 0;
    for (const out of outputs) {
      if (connectedOutputItems.has(out.itemId)) continue;
      const skId = nextNodeId('overflow');
      const itemName = profile.items[out.itemId]?.name ?? out.itemId;
      const sk: SinkNode = {
        id: skId,
        kind: 'sink',
        position: {
          x: Math.round(n.position.x + 340),
          y: Math.round(n.position.y + 40 + offsetIndex * 96),
        },
        label: `Overflow: ${itemName}`,
        itemId: out.itemId,
        isOverflowSink: true,
        sinkMode: 'storage',
      };
      nodes.push(sk);
      overflowNewNodeIds.add(skId);
      edges.push({
        id: nextEdgeId(),
        source: n.id,
        sourceHandle: `out-${out.itemId}`,
        target: skId,
        targetHandle: 'in-sink',
        itemId: out.itemId,
      });
      addedOverflowSinksCount++;
      offsetIndex++;
    }
  }

  const addedNodesCount = nodes.length - originalNodeIds.size;
  const addedEdgesCount = edges.length - originalEdgeCount;
  const changed = addedNodesCount > 0 || addedEdgesCount > 0;

  if (!changed) {
    return {
      graph: scope,
      changed: false,
      addedNodesCount: 0,
      addedEdgesCount: 0,
      wiredExistingCount: 0,
      addedOverflowSinksCount: 0,
      completedItems: [],
      message: 'Factory inputs are already fully supplied!',
    };
  }

  // 6. Position newly added upstream nodes cleanly to the left of the user's existing factory
  // while leaving EVERY existing user node right where they placed it.
  if (upstreamNewNodeIds.size > 0) {
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'LR', nodesep: 60, ranksep: 130, marginx: 20, marginy: 20 });
    g.setDefaultEdgeLabel(() => ({}));

    const upstreamNodes = nodes.filter((n) => upstreamNewNodeIds.has(n.id));
    for (const n of upstreamNodes) {
      const w = n.kind === 'machine' ? 260 : n.kind === 'source' || n.kind === 'sink' ? 190 : 160;
      const h = n.kind === 'machine' ? 145 : 72;
      g.setNode(n.id, { width: w, height: h });
    }
    for (const e of edges) {
      if (upstreamNewNodeIds.has(e.source) && upstreamNewNodeIds.has(e.target)) {
        g.setEdge(e.source, e.target);
      }
    }
    dagre.layout(g);

    let newMaxX = -Infinity;
    let newMinY = Infinity;
    let newMaxY = -Infinity;

    for (const n of upstreamNodes) {
      const pos = g.node(n.id);
      if (pos) {
        const x = pos.x - pos.width / 2;
        const y = pos.y - pos.height / 2;
        n.position = { x, y };
        newMaxX = Math.max(newMaxX, x + pos.width);
        newMinY = Math.min(newMinY, y);
        newMaxY = Math.max(newMaxY, y + pos.height);
      }
    }

    const existingSpatial = nodes.filter((n) => originalNodeIds.has(n.id) && n.kind !== 'note');
    if (existingSpatial.length > 0 && Number.isFinite(newMaxX)) {
      let existMinX = Infinity;
      let existMinY = Infinity;
      let existMaxY = -Infinity;
      for (const n of existingSpatial) {
        const h = n.kind === 'machine' ? 145 : 72;
        existMinX = Math.min(existMinX, n.position.x);
        existMinY = Math.min(existMinY, n.position.y);
        existMaxY = Math.max(existMaxY, n.position.y + h);
      }
      const existCenterY = (existMinY + existMaxY) / 2;
      const newCenterY = (newMinY + newMaxY) / 2;
      const shiftX = existMinX - 180 - newMaxX;
      const shiftY = existCenterY - newCenterY;

      for (const n of upstreamNodes) {
        n.position = {
          x: Math.round((n.position.x + shiftX) / 20) * 20,
          y: Math.round((n.position.y + shiftY) / 20) * 20,
        };
      }
    }
  }

  // Position any Phase-1 bridge splitters/mergers cleanly at the midpoint of their neighbors
  if (bridgeNewNodeIds.size > 0) {
    const byId = nodeMap();
    for (const bId of bridgeNewNodeIds) {
      const node = byId.get(bId);
      if (!node) continue;
      const neighbors: FactoryNode[] = [];
      for (const e of edges) {
        if (e.source === bId && byId.has(e.target)) neighbors.push(byId.get(e.target)!);
        if (e.target === bId && byId.has(e.source)) neighbors.push(byId.get(e.source)!);
      }
      if (neighbors.length > 0) {
        const avgX = neighbors.reduce((a, nb) => a + nb.position.x, 0) / neighbors.length;
        const avgY = neighbors.reduce((a, nb) => a + nb.position.y, 0) / neighbors.length;
        node.position = {
          x: Math.round(avgX / 20) * 20,
          y: Math.round(avgY / 20) * 20,
        };
      }
    }
  }

  const parts: string[] = [];
  if (addedNodesCount > 0) parts.push(`+${addedNodesCount} node${addedNodesCount === 1 ? '' : 's'}`);
  if (wiredExistingCount > 0) parts.push(`wired ${wiredExistingCount} existing connection${wiredExistingCount === 1 ? '' : 's'}`);
  if (addedOverflowSinksCount > 0) {
    parts.push(`${addedOverflowSinksCount} byproduct sink${addedOverflowSinksCount === 1 ? '' : 's'}`);
  }
  const message =
    parts.length > 0
      ? `Auto Complete finished: ${parts.join(', ')}.`
      : 'Auto Complete finished.';

  return {
    graph: { nodes, edges },
    changed: true,
    addedNodesCount,
    addedEdgesCount,
    wiredExistingCount,
    addedOverflowSinksCount,
    completedItems,
    message,
  };
}
