import dagre from '@dagrejs/dagre';
import type {
  FactoryEdge,
  FactoryGraph,
  FactoryNode,
  MachineNode,
  MergerNode,
  PriorityMergerNode,
  SinkNode,
  SourceNode,
  SplitterNode,
} from '../types/graph';
import type { ModProfile, ProfileItem, ProfileRecipe } from '../types/profile';
import { getHighsInstance } from '../solver/highsLoader';
import type { PlannerConstraints } from '../types/plannerConstraints';

export type PowerPlanMode = 'power_setup';

export interface PowerPlanRequest {
  /** Recipe id of the generator (a recipe on a machine with category "power" and powerGeneratedMW > 0). */
  generatorRecipeId: string;
  /** Target grid output in MW. */
  targetMW: number;
  maxTier: number;
  allowAlternates: boolean;
  constraints?: PlannerConstraints;
}

export interface PowerPlanSummary {
  mode: PowerPlanMode;
  generatorRecipeId: string;
  generatorMachineId: string;
  generatorName: string;
  generatorCount: number;
  generatorMWEach: number;
  targetMW: number;
  /** Gross MW from the generators, before grid-wide boosts such as the Alien Power Augmenter. */
  actualMW: number;
  /** Estimated MW used by the fuel chain machines (generators themselves are not counted). */
  estimatedFuelChainMW: number;
  estimatedNetMW: number;
  fuelInputs: Array<{ itemId: string; ratePerMin: number }>;
  selectedRecipes: Array<{ recipeId: string; machineCount: number }>;
  rawInputs: Array<{ itemId: string; ratePerMin: number }>;
  byproducts: Array<{ itemId: string; ratePerMin: number }>;
  /** True when the generators need no fuel chain (geothermal, solar, wind, unfueled). */
  fuelFree: boolean;
}

export interface PowerPlanResult {
  graph: FactoryGraph;
  summary: PowerPlanSummary;
}

function roundRate(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function fmtCoeff(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return '0';
  const s = n.toFixed(8).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

let pwrSeq = 1;
function pid(prefix: string): string {
  return `pwr_${prefix}_${pwrSeq++}`;
}

export function getRecipeGeneratedMW(profile: ModProfile, recipe: ProfileRecipe): number {
  const machine = profile.machines[recipe.machineId];
  return recipe.powerGeneratedMW ?? machine?.powerGeneratedMW ?? 0;
}

/** Lists generator recipes available for the given tier / alternate settings. */
export function listPowerRecipes(
  profile: ModProfile,
  maxTier: number,
  allowAlternates: boolean
): ProfileRecipe[] {
  return Object.values(profile.recipes)
    .filter((r) => {
      const machine = profile.machines[r.machineId];
      if (!machine || machine.category !== 'power') return false;
      if (getRecipeGeneratedMW(profile, r) <= 0) return false;
      if (r.tier > maxTier) return false;
      if (!allowAlternates && r.isAlternate) return false;
      return true;
    })
    .sort((a, b) => {
      if (a.isAlternate !== b.isAlternate) return a.isAlternate ? 1 : -1;
      if (a.tier !== b.tier) return a.tier - b.tier;
      return a.name.localeCompare(b.name);
    });
}

function isNaturalRawItem(item: ProfileItem, producingRecipes: ProfileRecipe[]): boolean {
  if (item.isRawResource) return true;
  if (producingRecipes.length === 0) return true;
  return producingRecipes.every((r) => r.inputs.length === 0);
}

/**
 * Plans a full power setup: the chosen generator type sized for targetMW, plus the whole fuel
 * production chain behind it (miners/extractors become raw source nodes, byproducts go to
 * overflow sinks). Uses an LP to pick the least-machine fuel recipes.
 */
export async function planPowerSetup(
  profile: ModProfile,
  req: PowerPlanRequest
): Promise<PowerPlanResult> {
  const highs = await getHighsInstance();
  const recipe = profile.recipes[req.generatorRecipeId];
  if (!recipe) {
    throw new Error(`Generator recipe "${req.generatorRecipeId}" does not exist in this profile.`);
  }
  const machine = profile.machines[recipe.machineId];
  if (!machine || machine.category !== 'power') {
    throw new Error(`Recipe "${recipe.name}" is not a power generator recipe.`);
  }
  const mwEach = getRecipeGeneratedMW(profile, recipe);
  if (mwEach <= 0) {
    throw new Error(`Recipe "${recipe.name}" does not generate power.`);
  }
  if (recipe.tier > req.maxTier) {
    throw new Error(
      `"${recipe.name}" unlocks at Tier ${recipe.tier} (currently Tier ≤ ${req.maxTier}). Raise the Milestone Tier slider to at least Tier ${recipe.tier}.`
    );
  }
  if (recipe.isAlternate && !req.allowAlternates) {
    throw new Error(`"${recipe.name}" is an Alternate recipe. Enable "Allow Alternate Recipes".`);
  }

  const requestedMW = Number(req.targetMW);
  if (!Number.isFinite(requestedMW) || requestedMW <= 0) {
    throw new Error('Enter a target power above 0 MW.');
  }

  const noUnderclock = Boolean(req.constraints?.noUnderclocking);
  let generatorCount = noUnderclock
    ? Math.max(1, Math.ceil(requestedMW / mwEach - 1e-6))
    : roundRate(requestedMW / mwEach);
  if (generatorCount <= 0) generatorCount = noUnderclock ? 1 : 1 / mwEach;
  generatorCount = noUnderclock
    ? Math.round(generatorCount)
    : roundRate(generatorCount);
  const actualMW = roundRate(generatorCount * mwEach);

  // Per-generator fuel inputs and byproducts, scaled to the generator count.
  const fuelInputs: Array<{ itemId: string; ratePerMin: number }> = [];
  const genByproducts = new Map<string, number>();
  for (const inp of recipe.inputs) {
    const rate = roundRate((inp.amount / recipe.durationSec) * 60 * generatorCount);
    if (rate > 1e-6) fuelInputs.push({ itemId: inp.itemId, ratePerMin: rate });
  }
  for (const out of recipe.outputs) {
    const rate = (out.amount / recipe.durationSec) * 60 * generatorCount;
    if (rate > 1e-6) genByproducts.set(out.itemId, (genByproducts.get(out.itemId) ?? 0) + rate);
  }
  const demandByItem = new Map<string, number>();
  for (const f of fuelInputs) demandByItem.set(f.itemId, f.ratePerMin);

  // --- Fuel chain LP (multi-demand variant of the production chain planner) ---
  const sourceNodeByItem = new Map<string, SourceNode>();
  const activeRecipes: Array<{ recipe: ProfileRecipe; machineCount: number }> = [];
  const rawInputs: Array<{ itemId: string; ratePerMin: number }> = [];
  const byproductRates = new Map<string, number>(genByproducts);
  const nodes: FactoryNode[] = [];
  const edges: FactoryEdge[] = [];

  const generatorNode: MachineNode = {
    id: pid('gen'),
    kind: 'machine',
    position: { x: 0, y: 0 },
    recipeId: recipe.id,
    machineCount: generatorCount,
    overclock: 1.0,
    somersloops: 0,
  };
  nodes.push(generatorNode);

  if (fuelInputs.length > 0) {
    const eligibleRecipes = Object.values(profile.recipes).filter((r) => {
      if (r.outputs.length === 0) return false;
      const m = profile.machines[r.machineId];
      if (!m || m.category === 'power') return false;
      if (r.tier > req.maxTier) return false;
      if (!req.allowAlternates && r.isAlternate) return false;
      // Skip zero-input extractor recipes; raw sources handle those items directly.
      if (r.inputs.length === 0) return false;
      return true;
    });

    const producersByItem = new Map<string, ProfileRecipe[]>();
    for (const r of eligibleRecipes) {
      for (const o of r.outputs) {
        if (!producersByItem.has(o.itemId)) producersByItem.set(o.itemId, []);
        producersByItem.get(o.itemId)!.push(r);
      }
    }

    // Backwards-expand fuel items into the full set of relevant items and recipes.
    const relevantItems = new Set<string>(demandByItem.keys());
    const relevantRecipes = new Map<string, ProfileRecipe>();
    const queue: string[] = Array.from(demandByItem.keys());
    while (queue.length > 0) {
      const itemId = queue.shift()!;
      const item = profile.items[itemId];
      const prods = producersByItem.get(itemId) ?? [];
      if (!item || isNaturalRawItem(item, prods)) continue;
      for (const r of prods) {
        if (relevantRecipes.has(r.id)) continue;
        relevantRecipes.set(r.id, r);
        for (const inp of r.inputs) {
          if (!relevantItems.has(inp.itemId)) {
            relevantItems.add(inp.itemId);
            queue.push(inp.itemId);
          }
        }
        for (const out of r.outputs) relevantItems.add(out.itemId);
      }
    }

    const recipeList = Array.from(relevantRecipes.values());
    const itemList = Array.from(relevantItems);
    const recipeVar = new Map<string, string>();
    const rawVar = new Map<string, string>();
    const excessVar = new Map<string, string>();
    const objTerms: string[] = [];
    const bounds: string[] = [];

    recipeList.forEach((r, idx) => {
      const v = `r${idx}`;
      recipeVar.set(r.id, v);
      bounds.push(` 0 <= ${v}`);
      objTerms.push(`+ ${fmtCoeff(r.isAlternate ? 1.3 : 1.0)} ${v}`);
    });
    itemList.forEach((itemId, idx) => {
      const rv = `raw${idx}`;
      const ev = `ex${idx}`;
      rawVar.set(itemId, rv);
      excessVar.set(itemId, ev);
      bounds.push(` 0 <= ${rv}`);
      bounds.push(` 0 <= ${ev}`);
      const item = profile.items[itemId];
      const prods = producersByItem.get(itemId) ?? [];
      const isRaw = item ? isNaturalRawItem(item, prods) : true;
      // Natural raw resources are cheap; importing a craftable item is a last-resort fallback.
      objTerms.push(`+ ${fmtCoeff(isRaw ? 15 : 100000)} ${rv}`);
      objTerms.push(`+ 0.5 ${ev}`);
    });

    const constraints: string[] = [];
    let cIdx = 0;
    for (const itemId of itemList) {
      const terms: string[] = [`+ 1 ${rawVar.get(itemId)!}`, `- 1 ${excessVar.get(itemId)!}`];
      for (const r of recipeList) {
        const v = recipeVar.get(r.id)!;
        let netPerMin = 0;
        for (const o of r.outputs) {
          if (o.itemId === itemId) netPerMin += (o.amount / r.durationSec) * 60;
        }
        for (const i of r.inputs) {
          if (i.itemId === itemId) netPerMin -= (i.amount / r.durationSec) * 60;
        }
        if (Math.abs(netPerMin) > 1e-9) {
          terms.push(`${netPerMin >= 0 ? '+' : '-'} ${fmtCoeff(Math.abs(netPerMin))} ${v}`);
        }
      }
      const demand = demandByItem.get(itemId) ?? 0;
      constraints.push(` c${cIdx++}: ${terms.join(' ')} = ${fmtCoeff(demand)}`);
    }

    const lp = [
      'Minimize',
      ` obj: ${objTerms.join(' ')}`,
      'Subject To',
      ...constraints,
      'Bounds',
      ...bounds,
      'End',
    ].join('\n');

    const solution = highs.solve(lp);
    if (solution.Status !== 'Optimal') {
      throw new Error(
        `Unable to plan a fuel chain for "${recipe.name}" (solver status: ${solution.Status}).`
      );
    }

    for (const r of recipeList) {
      const col = solution.Columns?.[recipeVar.get(r.id)!];
      const val = col && 'Primal' in col ? col.Primal : 0;
      if (val > 1e-4) {
        const machineCount = noUnderclock
          ? Math.max(1, Math.ceil(val - 1e-5))
          : roundRate(val);
        activeRecipes.push({ recipe: r, machineCount });
      }
    }
    for (const itemId of itemList) {
      const rCol = solution.Columns?.[rawVar.get(itemId)!];
      const rVal = rCol && 'Primal' in rCol ? rCol.Primal : 0;
      if (rVal > 1e-4) rawInputs.push({ itemId, ratePerMin: roundRate(rVal) });
      const eCol = solution.Columns?.[excessVar.get(itemId)!];
      const eVal = eCol && 'Primal' in eCol ? eCol.Primal : 0;
      if (eVal > 1e-4) {
        byproductRates.set(itemId, (byproductRates.get(itemId) ?? 0) + eVal);
      }
    }

    for (const raw of rawInputs) {
      const sn: SourceNode = {
        id: pid('src'),
        kind: 'source',
        position: { x: 0, y: 0 },
        itemId: raw.itemId,
        ratePerMin: raw.ratePerMin,
      };
      nodes.push(sn);
      sourceNodeByItem.set(raw.itemId, sn);
    }
  }

  const machineNodeByRecipe = new Map<string, MachineNode>();
  for (const ar of activeRecipes) {
    const mn: MachineNode = {
      id: pid('m'),
      kind: 'machine',
      position: { x: 0, y: 0 },
      recipeId: ar.recipe.id,
      machineCount: ar.machineCount,
      overclock: 1.0,
      somersloops: 0,
    };
    nodes.push(mn);
    machineNodeByRecipe.set(ar.recipe.id, mn);
  }

  const overflowSinkByItem = new Map<string, SinkNode>();
  for (const [itemId, rate] of byproductRates) {
    if (rate <= 1e-4) continue;
    const sk: SinkNode = {
      id: pid('overflow'),
      kind: 'sink',
      position: { x: 0, y: 0 },
      label: `Overflow: ${profile.items[itemId]?.name ?? itemId}`,
      itemId,
      isOverflowSink: true,
      sinkMode: 'storage',
    };
    nodes.push(sk);
    overflowSinkByItem.set(itemId, sk);
  }

  // Wire items: fuel chain items plus generator inputs/outputs.
  const wireItems = new Set<string>([
    ...Array.from(sourceNodeByItem.keys()),
    ...activeRecipes.flatMap((ar) => (ar.recipe.outputs.length > 0 ? ar.recipe.outputs.map((o) => o.itemId) : [])),
    ...recipe.inputs.map((i) => i.itemId),
    ...recipe.outputs.map((o) => o.itemId),
  ]);
  for (const ar of activeRecipes) {
    for (const inp of ar.recipe.inputs) wireItems.add(inp.itemId);
    for (const out of ar.recipe.outputs) wireItems.add(out.itemId);
  }

  const cascadeMergers = (
    itemId: string,
    inputs: Array<{ nodeId: string; handle?: string }>
  ): { nodeId: string; handle?: string } => {
    if (inputs.length === 1) return inputs[0];
    let remaining = [...inputs];
    while (remaining.length > 1) {
      const batch = remaining.slice(0, 3);
      const rest = remaining.slice(3);
      const mId = pid('mg');
      const mg: MergerNode = {
        id: mId,
        kind: 'merger',
        position: { x: 0, y: 0 },
        label: 'Merger',
        itemId,
      };
      nodes.push(mg);
      batch.forEach((sup, idx) => {
        edges.push({
          id: pid('e'),
          source: sup.nodeId,
          sourceHandle: sup.handle,
          target: mId,
          targetHandle: `in-${idx}`,
          itemId,
        });
      });
      remaining = [{ nodeId: mId, handle: 'out-0' }, ...rest];
    }
    return remaining[0];
  };

  for (const itemId of wireItems) {
    const suppliers: Array<{ nodeId: string; handle?: string; isRecycled: boolean }> = [];
    const consumers: Array<{ nodeId: string; handle?: string }> = [];

    const src = sourceNodeByItem.get(itemId);
    if (src) suppliers.push({ nodeId: src.id, handle: 'out-source', isRecycled: false });
    for (const ar of activeRecipes) {
      const mn = machineNodeByRecipe.get(ar.recipe.id)!;
      if (ar.recipe.outputs.some((o) => o.itemId === itemId)) {
        suppliers.push({ nodeId: mn.id, handle: `out-${itemId}`, isRecycled: true });
      }
      if (ar.recipe.inputs.some((i) => i.itemId === itemId)) {
        consumers.push({ nodeId: mn.id, handle: `in-${itemId}` });
      }
    }
    if (recipe.inputs.some((i) => i.itemId === itemId)) {
      consumers.push({ nodeId: generatorNode.id, handle: `in-${itemId}` });
    }
    if (recipe.outputs.some((o) => o.itemId === itemId)) {
      suppliers.push({
        nodeId: generatorNode.id,
        handle: `out-${itemId}`,
        isRecycled: true,
      });
    }
    const ovSink = overflowSinkByItem.get(itemId);
    if (ovSink) consumers.push({ nodeId: ovSink.id, handle: 'in-sink' });

    if (suppliers.length === 0 || consumers.length === 0) continue;

    let feedNodeId: string;
    let feedHandle: string | undefined;
    if (suppliers.length === 1) {
      feedNodeId = suppliers[0].nodeId;
      feedHandle = suppliers[0].handle;
    } else {
      const recycledSups = suppliers.filter((s) => s.isRecycled);
      const rawSups = suppliers.filter((s) => !s.isRecycled);
      if (recycledSups.length > 0 && rawSups.length > 0) {
        const primaryFeed = cascadeMergers(itemId, recycledSups);
        const secondaryFeed = cascadeMergers(itemId, rawSups);
        const pmId = pid('pm');
        const primaryEdgeId = pid('e');
        const pm: PriorityMergerNode = {
          id: pmId,
          kind: 'priority_merger',
          position: { x: 0, y: 0 },
          label: 'Priority Merger',
          itemId,
          priorityEdgeId: primaryEdgeId,
        };
        nodes.push(pm);
        edges.push({
          id: primaryEdgeId,
          source: primaryFeed.nodeId,
          sourceHandle: primaryFeed.handle,
          target: pmId,
          targetHandle: 'in-priority',
          priority: 'primary',
          itemId,
        });
        edges.push({
          id: pid('e'),
          source: secondaryFeed.nodeId,
          sourceHandle: secondaryFeed.handle,
          target: pmId,
          targetHandle: 'in-secondary',
          priority: 'secondary',
          itemId,
        });
        feedNodeId = pmId;
        feedHandle = 'out-0';
      } else {
        const merged = cascadeMergers(
          itemId,
          suppliers.map((s) => ({ nodeId: s.nodeId, handle: s.handle }))
        );
        feedNodeId = merged.nodeId;
        feedHandle = merged.handle;
      }
    }

    if (consumers.length === 1) {
      edges.push({
        id: pid('e'),
        source: feedNodeId,
        sourceHandle: feedHandle,
        target: consumers[0].nodeId,
        targetHandle: consumers[0].handle,
        itemId,
      });
    } else {
      let curSourceId = feedNodeId;
      let curSourceHandle = feedHandle;
      let remaining = [...consumers];
      while (remaining.length > 1) {
        const spId = pid('sp');
        const sp: SplitterNode = {
          id: spId,
          kind: 'splitter',
          position: { x: 0, y: 0 },
          label: 'Splitter',
          itemId,
        };
        nodes.push(sp);
        edges.push({
          id: pid('e'),
          source: curSourceId,
          sourceHandle: curSourceHandle,
          target: spId,
          targetHandle: 'in-0',
          itemId,
        });
        if (remaining.length <= 3) {
          remaining.forEach((con, idx) => {
            edges.push({
              id: pid('e'),
              source: spId,
              sourceHandle: `out-${idx}`,
              target: con.nodeId,
              targetHandle: con.handle,
              itemId,
            });
          });
          remaining = [];
        } else {
          for (let idx = 0; idx < 2; idx++) {
            const con = remaining[idx];
            edges.push({
              id: pid('e'),
              source: spId,
              sourceHandle: `out-${idx}`,
              target: con.nodeId,
              targetHandle: con.handle,
              itemId,
            });
          }
          curSourceId = spId;
          curSourceHandle = 'out-2';
          remaining = remaining.slice(2);
        }
      }
    }
  }

  // Dagre Left-to-Right Auto-Layout
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: 60, ranksep: 130, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) {
    const w = n.kind === 'machine' ? 260 : n.kind === 'source' || n.kind === 'sink' ? 190 : 160;
    const h = n.kind === 'machine' ? 145 : 72;
    g.setNode(n.id, { width: w, height: h });
  }
  for (const e of edges) g.setEdge(e.source, e.target);
  dagre.layout(g);
  for (const n of nodes) {
    const pos = g.node(n.id);
    if (pos) {
      n.position = {
        x: Math.round(pos.x - pos.width / 2),
        y: Math.round(pos.y - pos.height / 2),
      };
    }
  }

  // Estimated fuel chain consumption (buildings only; generators report 0 MW here).
  let estimatedFuelChainMW = 0;
  for (const ar of activeRecipes) {
    const m = profile.machines[ar.recipe.machineId];
    if (m && m.powerMW > 0) estimatedFuelChainMW += m.powerMW * ar.machineCount;
  }
  estimatedFuelChainMW = roundRate(estimatedFuelChainMW);

  const byproducts: Array<{ itemId: string; ratePerMin: number }> = [];
  for (const [itemId, rate] of byproductRates) {
    if (rate > 1e-4) byproducts.push({ itemId, ratePerMin: roundRate(rate) });
  }

  return {
    graph: { nodes, edges },
    summary: {
      mode: 'power_setup',
      generatorRecipeId: recipe.id,
      generatorMachineId: machine.id,
      generatorName: recipe.name,
      generatorCount,
      generatorMWEach: mwEach,
      targetMW: roundRate(requestedMW),
      actualMW,
      estimatedFuelChainMW,
      estimatedNetMW: roundRate(actualMW - estimatedFuelChainMW),
      fuelInputs,
      selectedRecipes: activeRecipes.map((ar) => ({
        recipeId: ar.recipe.id,
        machineCount: ar.machineCount,
      })),
      rawInputs,
      byproducts,
      fuelFree: fuelInputs.length === 0,
    },
  };
}
