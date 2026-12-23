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
import type { ModProfile, ProfileItem, ProfileMachine, ProfileRecipe } from '../types/profile';
import { getHighsInstance } from '../solver/highsLoader';
import { computeTarjanSccs } from '../solver/tarjan';
import type { PlannerConstraints } from '../types/plannerConstraints';

export type WizardPlanMode = 'target_output' | 'maximize_output';

export interface WizardTargetOutput {
  itemId: string;
  /**
   * In 'target_output' mode: desired production rate (/min or m³/min).
   * In 'maximize_output' mode: relative output weight/ratio when maximizing multiple targets together.
   */
  ratePerMin: number;
}

export interface WizardPlanRequest {
  /** Primary target item ID (kept for single-target callers; superseded when targetOutputs is provided). */
  targetItemId: string;
  /** Primary target rate (/min or m³/min); superseded when targetOutputs is provided. */
  targetRatePerMin: number;
  /** Optional list of 1+ target items to manufacture together in one shared optimal factory. */
  targetOutputs?: WizardTargetOutput[];
  maxTier: number;
  allowAlternates: boolean;
  /** 'target_output' (default) hits target rates (respecting any resourceBudgets); 'maximize_output' maximizes targets from resourceBudgets. */
  mode?: WizardPlanMode;
  /** Map of itemId -> max dedicated/capped supply rate (/min or m³/min) enforced in BOTH modes. Setting a rate to 0 bans the resource. */
  resourceBudgets?: Record<string, number>;
  /** Explicit list of banned resource/item IDs (0 supply allowed & excluded as recipe inputs so the optimizer routes around them via alternates). */
  bannedResourceIds?: string[];
  /** When true (and resourceBudgets is non-empty), strictly forbids pulling any unlisted raw resources. */
  strictResourceBudget?: boolean;
  /** Optional map of itemId -> preferred recipeId. */
  preferredRecipeByItem?: Record<string, string>;
  /** Optional explicit list of itemIds treated as raw inputs. */
  rawResourceOverrides?: string[];
  /** Planner preferences; `noUnderclocking` rounds every machine group up to whole machines. */
  constraints?: PlannerConstraints;
}

export interface WizardPlanResult {
  graph: FactoryGraph;
  summary: {
    mode: WizardPlanMode;
    targetItemId: string;
    targetRatePerMin: number;
    /** Achieved output rate for every requested target item. */
    targetOutputs: Array<{ itemId: string; ratePerMin: number; requestedRatePerMin: number }>;
    selectedRecipes: Array<{ recipeId: string; machineCount: number }>;
    rawInputs: Array<{ itemId: string; ratePerMin: number; budgetPerMin?: number }>;
    byproducts: Array<{ itemId: string; ratePerMin: number }>;
    /** Dedicated/capped resource itemIds that reached their configured budget cap (bottlenecks). */
    limitingResourceIds: string[];
    /** Resource/item IDs explicitly banned during planning. */
    bannedResourceIds: string[];
  };
}

export interface RelevantRawResource {
  itemId: string;
  /** True when required along standard/preferred recipes (false if only introduced by alternates). */
  fromStandardPath: boolean;
}

function isNaturalRawItem(
  item: ProfileItem,
  producingRecipes: ProfileRecipe[],
  allProfileProducers?: ProfileRecipe[],
  machines?: Record<string, ProfileMachine>
): boolean {
  if (item.isRawResource) return true;
  const sourceProds = allProfileProducers ?? producingRecipes;
  if (sourceProds.length === 0) return true;
  // Only input-less recipes on extraction machines (never 0-input powered production machines
  // like Converter) classify an item as a natural raw resource.
  return sourceProds.every(
    (r) => r.inputs.length === 0 && (!machines || machines[r.machineId]?.category === 'extraction')
  );
}

function buildAllProfileProducers(profile: ModProfile): Map<string, ProfileRecipe[]> {
  const map = new Map<string, ProfileRecipe[]>();
  for (const r of Object.values(profile.recipes)) {
    if (r.outputs.length === 0) continue;
    const m = profile.machines[r.machineId];
    if (!m || m.category === 'power') continue;
    for (const o of r.outputs) {
      if (!map.has(o.itemId)) map.set(o.itemId, []);
      map.get(o.itemId)!.push(r);
    }
  }
  return map;
}

function fmtCoeff(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return '0';
  const s = n.toFixed(8).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

function roundRate(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * High-precision rounding matching `fmtCoeff` (8 decimals) and preserving 6 significant
 * figures for micro-scale values (< 1e-4) so fractional machine counts and loop feeds never
 * drift past solver headroom tolerances or truncate to 0.
 */
function roundExact(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  if (Math.abs(n) >= 1e-4) return Math.round(n * 1e8) / 1e8;
  return Number(n.toPrecision(6));
}

function getMaxRecipeRatePerMin(recipe: ProfileRecipe): number {
  if (recipe.durationSec <= 0) return 0;
  const inTotals = new Map<string, number>();
  for (const inp of recipe.inputs) {
    inTotals.set(inp.itemId, (inTotals.get(inp.itemId) ?? 0) + inp.amount);
  }
  const outTotals = new Map<string, number>();
  for (const out of recipe.outputs) {
    outTotals.set(out.itemId, (outTotals.get(out.itemId) ?? 0) + out.amount);
  }
  let maxAmount = 0;
  for (const amt of inTotals.values()) {
    if (amt > maxAmount) maxAmount = amt;
  }
  for (const amt of outTotals.values()) {
    if (amt > maxAmount) maxAmount = amt;
  }
  return (maxAmount / recipe.durationSec) * 60;
}

let wizSeq = 1;
function wid(prefix: string): string {
  return `wiz_${prefix}_${wizSeq++}`;
}

function buildEligibleProducers(
  profile: ModProfile,
  targetItemIds: Set<string>,
  maxTier: number,
  allowAlternates: boolean,
  preferredSet: Set<string>,
  bannedSet?: Set<string>
): { effectiveMaxTier: number; producersByItem: Map<string, ProfileRecipe[]> } {
  // If the user explicitly selected a preferred recipe above maxTier, lift effectiveMaxTier
  // so its required intermediate ingredients can also be crafted instead of falling back to raw import.
  let effectiveMaxTier = maxTier;
  for (const prefId of preferredSet) {
    const rec = profile.recipes[prefId];
    if (rec && rec.tier > effectiveMaxTier) {
      effectiveMaxTier = rec.tier;
    }
  }

  const eligibleRecipes = Object.values(profile.recipes).filter((r) => {
    if (r.outputs.length === 0) return false;
    const machine = profile.machines[r.machineId];
    if (!machine || machine.category === 'power') return false;
    // Banned resources cannot be consumed as inputs or extracted directly
    if (bannedSet && bannedSet.size > 0) {
      if (r.inputs.some((i) => bannedSet.has(i.itemId))) return false;
      if (r.inputs.length === 0 && r.outputs.some((o) => bannedSet.has(o.itemId))) return false;
    }
    if (preferredSet.has(r.id)) return true;
    if (r.tier > effectiveMaxTier) return false;
    if (!allowAlternates && r.isAlternate) return false;
    // Skip zero-input extraction recipes for non-target raw harvesting if raw source handles it cleanly.
    // Keep zero-input powered production recipes (e.g. Converter -> Excited Photonic Matter) so their
    // machine count and power draw are accurately modeled.
    if (
      r.inputs.length === 0 &&
      machine.category === 'extraction' &&
      !r.outputs.some((o) => targetItemIds.has(o.itemId))
    ) {
      return false;
    }
    return true;
  });

  const producersByItem = new Map<string, ProfileRecipe[]>();
  for (const r of eligibleRecipes) {
    for (const o of r.outputs) {
      if (!producersByItem.has(o.itemId)) producersByItem.set(o.itemId, []);
      producersByItem.get(o.itemId)!.push(r);
    }
  }

  return { effectiveMaxTier, producersByItem };
}

function collectReachableChain(
  profile: ModProfile,
  targetItemIds: string[],
  producersByItem: Map<string, ProfileRecipe[]>,
  rawOverrideSet: Set<string>,
  preferredRecipeByItem?: Record<string, string>
): { relevantItems: Set<string>; relevantRecipes: Map<string, ProfileRecipe> } {
  const targetSet = new Set(targetItemIds);
  const relevantItems = new Set<string>(targetItemIds);
  // Track items whose producers have been queued for expansion separately from
  // `relevantItems`, so an item first seen only as a recipe byproduct output is
  // still expanded if another recipe later consumes it as an input.
  const expandedItems = new Set<string>(targetItemIds);
  const relevantRecipes = new Map<string, ProfileRecipe>();
  const queue: string[] = [...targetItemIds];

  while (queue.length > 0) {
    const itemId = queue.shift()!;
    const item = profile.items[itemId];
    const prods = producersByItem.get(itemId) ?? [];

    // Do not expand natural raw resources unless it is one of the explicit target items
    if (
      !targetSet.has(itemId) &&
      item &&
      (rawOverrideSet.has(itemId) || isNaturalRawItem(item, prods, undefined, profile.machines))
    ) {
      continue;
    }

    const prefId = preferredRecipeByItem?.[itemId];
    const chosenProds =
      prefId && prods.some((p) => p.id === prefId)
        ? prods.filter((p) => p.id === prefId)
        : prods;

    for (const r of chosenProds) {
      if (relevantRecipes.has(r.id)) continue;
      relevantRecipes.set(r.id, r);
      for (const inp of r.inputs) {
        relevantItems.add(inp.itemId);
        if (!expandedItems.has(inp.itemId)) {
          expandedItems.add(inp.itemId);
          queue.push(inp.itemId);
        }
      }
      for (const out of r.outputs) {
        relevantItems.add(out.itemId);
      }
    }
  }

  return { relevantItems, relevantRecipes };
}

/**
 * Returns natural raw resources reachable backwards from one or more target items,
 * ordered with standard/preferred-path resources first, followed by alternate-only resources.
 */
export function getRelevantRawResourcesForTargets(
  profile: ModProfile,
  targetItemIds: string[],
  maxTier: number,
  allowAlternates: boolean,
  preferredRecipeByItem?: Record<string, string>
): RelevantRawResource[] {
  const validTargets = Array.from(new Set(targetItemIds.filter((id) => Boolean(profile.items[id]))));
  if (validTargets.length === 0) return [];

  const targetSet = new Set(validTargets);
  const preferredSet = new Set(Object.values(preferredRecipeByItem ?? {}).filter(Boolean));
  const emptyOverrides = new Set<string>();
  const allProfileProducers = buildAllProfileProducers(profile);

  const extractRawIds = (allowAlts: boolean): string[] => {
    const { producersByItem } = buildEligibleProducers(
      profile,
      targetSet,
      maxTier,
      allowAlts,
      preferredSet
    );
    const { relevantItems } = collectReachableChain(
      profile,
      validTargets,
      producersByItem,
      emptyOverrides,
      preferredRecipeByItem
    );
    const rawIds: string[] = [];
    for (const itemId of relevantItems) {
      if (targetSet.has(itemId)) continue;
      const item = profile.items[itemId];
      if (!item) continue;
      const prods = producersByItem.get(itemId) ?? [];
      const allProds = allProfileProducers.get(itemId) ?? [];
      if (isNaturalRawItem(item, prods, allProds, profile.machines)) {
        rawIds.push(itemId);
      }
    }
    return rawIds;
  };

  const results: RelevantRawResource[] = [];
  const seen = new Set<string>();

  for (const id of extractRawIds(false)) {
    if (!seen.has(id)) {
      seen.add(id);
      results.push({ itemId: id, fromStandardPath: true });
    }
  }

  if (allowAlternates) {
    for (const id of extractRawIds(true)) {
      if (!seen.has(id)) {
        seen.add(id);
        results.push({ itemId: id, fromStandardPath: false });
      }
    }
  }

  return results;
}

/**
 * Returns natural raw resources reachable backwards from targetItemId, ordered with
 * standard/preferred-path resources first, followed by alternate-only resources.
 */
export function getRelevantRawResources(
  profile: ModProfile,
  targetItemId: string,
  maxTier: number,
  allowAlternates: boolean,
  preferredRecipeId?: string
): RelevantRawResource[] {
  return getRelevantRawResourcesForTargets(
    profile,
    [targetItemId],
    maxTier,
    allowAlternates,
    preferredRecipeId ? { [targetItemId]: preferredRecipeId } : undefined
  );
}

function normalizeTargetOutputs(profile: ModProfile, req: WizardPlanRequest): WizardTargetOutput[] {
  const rawList: WizardTargetOutput[] =
    req.targetOutputs && req.targetOutputs.length > 0
      ? req.targetOutputs
      : [{ itemId: req.targetItemId, ratePerMin: req.targetRatePerMin }];

  const merged = new Map<string, number>();
  for (const entry of rawList) {
    if (!entry.itemId || !profile.items[entry.itemId]) {
      throw new Error(`Target item "${entry.itemId}" does not exist in profile "${profile.id}".`);
    }
    const rate = Number(entry.ratePerMin);
    if (!Number.isFinite(rate) || rate <= 0) {
      const itemName = profile.items[entry.itemId]?.name ?? entry.itemId;
      throw new Error(`Target rate for "${itemName}" must be greater than 0.`);
    }
    merged.set(entry.itemId, (merged.get(entry.itemId) ?? 0) + rate);
  }
  if (merged.size === 0) {
    throw new Error('Select at least one target item to build a production plan.');
  }
  return Array.from(merged.entries()).map(([itemId, ratePerMin]) => ({ itemId, ratePerMin }));
}

/**
 * Stateless Auto-Expand Production Chain Planner:
 * Uses HiGHS LP to select optimal recipe mix & exact machine counts for 1+ target items
 * (either hitting target rates within optional resource limits, or maximizing multi-item output
 * from dedicated resource budgets), synthesizes a clean wired FactoryGraph (with Splitters,
 * Mergers, and Priority Mergers for loops), and lays it out via Dagre.
 */
export async function planProductionChain(
  profile: ModProfile,
  req: WizardPlanRequest
): Promise<WizardPlanResult> {
  const highs = await getHighsInstance();
  const mode: WizardPlanMode = req.mode ?? 'target_output';
  const targets = normalizeTargetOutputs(profile, req);
  const targetIds = targets.map((t) => t.itemId);
  const targetSet = new Set(targetIds);
  const primaryTarget = targets[0];
  const targetSummaryLabel =
    targets.length === 1
      ? profile.items[primaryTarget.itemId]?.name ?? primaryTarget.itemId
      : targets.map((t) => profile.items[t.itemId]?.name ?? t.itemId).join(', ');

  // Validate banned resources and dedicated/capped resource budgets (supported in BOTH modes!)
  const bannedSet = new Set<string>();
  for (const itemId of req.bannedResourceIds ?? []) {
    if (!profile.items[itemId]) continue;
    if (targetSet.has(itemId)) {
      const conflictName = profile.items[itemId]?.name ?? itemId;
      throw new Error(
        `Cannot ban "${conflictName}" when it is also one of your target output items.`
      );
    }
    bannedSet.add(itemId);
  }

  const validBudgets = new Map<string, number>();
  for (const [itemId, rawRate] of Object.entries(req.resourceBudgets ?? {})) {
    const rate = Number(rawRate);
    if (!Number.isFinite(rate) || rate < 0) continue;
    if (!profile.items[itemId]) continue;
    if (targetSet.has(itemId)) {
      const conflictName = profile.items[itemId]?.name ?? itemId;
      throw new Error(
        `Cannot limit "${conflictName}" as an input resource when it is also a target output item.`
      );
    }
    if (rate === 0) {
      bannedSet.add(itemId);
      continue;
    }
    if (!bannedSet.has(itemId)) {
      validBudgets.set(itemId, rate);
    }
  }
  if (mode === 'maximize_output' && validBudgets.size === 0) {
    throw new Error(
      `Add at least one dedicated resource with a rate > 0 to calculate the maximum "${targetSummaryLabel}" output.`
    );
  }

  const strictBudget = Boolean(req.strictResourceBudget) && validBudgets.size > 0;
  const preferredSet = new Set(Object.values(req.preferredRecipeByItem ?? {}).filter(Boolean));
  const rawOverrideSet = new Set<string>(req.rawResourceOverrides ?? []);
  for (const budgetedId of validBudgets.keys()) {
    // Treating budgeted items as raw overrides allows capping/dedicating either raw ores OR intermediates
    // (e.g. 240/min Iron Ingot) without expanding upstream behind them.
    rawOverrideSet.add(budgetedId);
  }
  for (const bannedId of bannedSet) {
    rawOverrideSet.add(bannedId);
  }

  const allProfileProducers = buildAllProfileProducers(profile);
  const { effectiveMaxTier, producersByItem } = buildEligibleProducers(
    profile,
    targetSet,
    req.maxTier,
    req.allowAlternates,
    preferredSet,
    bannedSet
  );

  const { relevantItems, relevantRecipes } = collectReachableChain(
    profile,
    targetIds,
    producersByItem,
    rawOverrideSet,
    req.preferredRecipeByItem
  );

  const recipeList = Array.from(relevantRecipes.values());
  const itemList = Array.from(relevantItems);

  // Check every target item has at least one unlocked producing recipe (if craftable in profile)
  for (const target of targets) {
    const tName = profile.items[target.itemId]?.name ?? target.itemId;
    const hasReachableProducer = recipeList.some((r) =>
      r.outputs.some((o) => o.itemId === target.itemId)
    );
    if (!hasReachableProducer) {
      const allTargetProducers = Object.values(profile.recipes).filter((r) => {
        const m = profile.machines[r.machineId];
        return m && m.category !== 'power' && r.outputs.some((o) => o.itemId === target.itemId);
      });
      if (allTargetProducers.length > 0) {
        const stdProducers = allTargetProducers.filter((r) => !r.isAlternate);
        const minAnyTier = Math.min(...allTargetProducers.map((r) => r.tier));
        const minStdTier =
          stdProducers.length > 0 ? Math.min(...stdProducers.map((r) => r.tier)) : minAnyTier;
        if (minStdTier > effectiveMaxTier) {
          throw new Error(
            `No unlocked recipes produce "${tName}" at Tier ≤ ${effectiveMaxTier}. Raise the Milestone Tier slider to at least Tier ${minStdTier}.`
          );
        }
        if (!req.allowAlternates && stdProducers.length === 0) {
          throw new Error(
            `"${tName}" only has Alternate recipes available at Tier ≤ ${effectiveMaxTier}. Enable "Allow Alternate Recipes" to plan it.`
          );
        }
        if (bannedSet.size > 0) {
          const bannedNames = Array.from(bannedSet)
            .map((id) => profile.items[id]?.name ?? id)
            .join(', ');
          const altHint = !req.allowAlternates
            ? ' Enable "Allow Alternate Recipes" to search for alternate paths that avoid banned resources.'
            : '';
          throw new Error(
            `No unlocked recipes can produce "${tName}" without ${bannedNames}.${altHint}`
          );
        }
      }
    }
  }

  if (mode === 'maximize_output') {
    const relevantBudgetIds = Array.from(validBudgets.keys()).filter((id) => relevantItems.has(id));
    if (relevantBudgetIds.length === 0) {
      const budgetNames = Array.from(validBudgets.keys())
        .map((id) => profile.items[id]?.name ?? id)
        .join(', ');
      const suggested = getRelevantRawResourcesForTargets(
        profile,
        targetIds,
        effectiveMaxTier,
        req.allowAlternates,
        req.preferredRecipeByItem
      )
        .slice(0, 4)
        .map((r) => profile.items[r.itemId]?.name ?? r.itemId);
      const hint = suggested.length > 0 ? ` Try dedicating ${suggested.join(', ')} instead.` : '';
      throw new Error(
        `None of the dedicated resources (${budgetNames}) are used by unlocked recipes for "${targetSummaryLabel}".${hint}`
      );
    }
  }

  const recipeVar = new Map<string, string>();
  const rawVar = new Map<string, string>();
  const excessVar = new Map<string, string>();

  const objTerms: string[] = [];
  const bounds: string[] = [];
  const flowTermRows = new Map<string, string[]>();

  recipeList.forEach((r, idx) => {
    const v = `r${idx}`;
    recipeVar.set(r.id, v);
    bounds.push(` 0 <= ${v}`);
    const weight = preferredSet.has(r.id) ? 0.1 : r.isAlternate ? 1.3 : 1.0;
    objTerms.push(`+ ${fmtCoeff(weight)} ${v}`);
  });

  itemList.forEach((itemId, idx) => {
    const rv = `raw${idx}`;
    const ev = `ex${idx}`;
    rawVar.set(itemId, rv);
    excessVar.set(itemId, ev);

    const item = profile.items[itemId];
    const prods = producersByItem.get(itemId) ?? [];
    const allProds = allProfileProducers.get(itemId) ?? [];
    const isRaw =
      !targetSet.has(itemId) &&
      (rawOverrideSet.has(itemId) ||
        (item ? isNaturalRawItem(item, prods, allProds, profile.machines) : true));

    const budget = validBudgets.get(itemId);
    if (bannedSet.has(itemId)) {
      bounds.push(` 0 <= ${rv} <= 0`);
    } else if (budget !== undefined) {
      bounds.push(` 0 <= ${rv} <= ${fmtCoeff(budget)}`);
    } else if (strictBudget) {
      // Strictly disallow unlisted raw resources or conjured intermediates
      bounds.push(` 0 <= ${rv} <= 0`);
    } else if (isRaw) {
      bounds.push(` 0 <= ${rv}`);
    } else {
      // Disallow conjuring target items or unbudgeted/locked craftable intermediates out of thin air
      bounds.push(` 0 <= ${rv} <= 0`);
    }
    bounds.push(` 0 <= ${ev}`);

    const rawWeight = isRaw ? 15 : 100000;
    objTerms.push(`+ ${fmtCoeff(rawWeight)} ${rv}`);
    objTerms.push(`+ 0.5 ${ev}`);
  });

  // Precompute flow balance LHS terms per relevant item (reused by Pass 1 and Pass 2)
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

    flowTermRows.set(itemId, terms);
  }

  const targetWeightByItem = new Map<string, number>();
  for (const t of targets) {
    targetWeightByItem.set(t.itemId, t.ratePerMin);
  }

  // Helper: solve max scalar scale `t_scale` producing `t_scale * weight_i` of each target
  const solveMaxScale = () => {
    const pass1Constraints: string[] = [];
    let c1Idx = 0;
    for (const itemId of itemList) {
      const baseTerms = flowTermRows.get(itemId)!;
      const w = targetWeightByItem.get(itemId);
      if (w !== undefined) {
        pass1Constraints.push(` c${c1Idx++}: ${baseTerms.join(' ')} - ${fmtCoeff(w)} t_scale = 0`);
      } else {
        pass1Constraints.push(` c${c1Idx++}: ${baseTerms.join(' ')} = 0`);
      }
    }

    const pass1Lp = [
      'Maximize',
      ' obj: + 1 t_scale',
      'Subject To',
      ...pass1Constraints,
      'Bounds',
      ...bounds,
      ' 0 <= t_scale',
      'End',
    ].join('\n');

    return highs.solve(pass1Lp);
  };

  const achievedRateByItem = new Map<string, number>();
  const pass2RhsByItem = new Map<string, number>();

  for (const t of targets) {
    achievedRateByItem.set(t.itemId, t.ratePerMin);
    pass2RhsByItem.set(t.itemId, t.ratePerMin);
  }

  // Pass 1 (maximize_output mode only): find the exact maximum scale achievable under resourceBudgets
  if (mode === 'maximize_output') {
    const pass1Sol = solveMaxScale();
    if (pass1Sol.Status === 'Unbounded') {
      const budgetNames = Array.from(validBudgets.keys())
        .map((id) => profile.items[id]?.name ?? id)
        .join(', ');
      const unbudgetedRaws = itemList
        .filter((id) => {
          if (targetSet.has(id) || validBudgets.has(id)) return false;
          const item = profile.items[id];
          const prods = producersByItem.get(id) ?? [];
          const allProds = allProfileProducers.get(id) ?? [];
          return Boolean(item && isNaturalRawItem(item, prods, allProds, profile.machines));
        })
        .slice(0, 3)
        .map((id) => profile.items[id]?.name ?? id);
      const hint =
        unbudgetedRaws.length > 0
          ? ` Add a cap on ${unbudgetedRaws.join(', ')}, enable "Restrict to listed resources only", or pick a Preferred Recipe.`
          : ' Try enabling "Restrict to listed resources only" or selecting a specific Preferred Recipe.';
      throw new Error(
        `Maximum output of "${targetSummaryLabel}" is unbounded because another recipe path can produce it without being limited by ${budgetNames}.${hint}`
      );
    }

    const tCol = pass1Sol.Columns?.t_scale;
    const maxScale = tCol && 'Primal' in tCol ? tCol.Primal : 0;
    if (pass1Sol.Status !== 'Optimal' || !Number.isFinite(maxScale) || maxScale <= 1e-6) {
      if (bannedSet.size > 0) {
        const bannedNames = Array.from(bannedSet)
          .map((id) => profile.items[id]?.name ?? id)
          .join(', ');
        const altHint = !req.allowAlternates
          ? ' Try enabling "Allow Alternate Recipes" so the planner can route around banned resources.'
          : '';
        throw new Error(
          `Cannot produce "${targetSummaryLabel}" without ${bannedNames} under your current Tier and resource limits.${altHint}`
        );
      }
      const missingRaws = strictBudget
        ? getRelevantRawResourcesForTargets(
            profile,
            targetIds,
            effectiveMaxTier,
            req.allowAlternates,
            req.preferredRecipeByItem
          )
            .filter((r) => r.fromStandardPath && !validBudgets.has(r.itemId))
            .map((r) => profile.items[r.itemId]?.name ?? r.itemId)
        : [];
      const missingHint =
        missingRaws.length > 0
          ? ` Missing required raw resources: ${missingRaws.join(', ')} (add them or uncheck "Restrict to listed resources only").`
          : '';
      throw new Error(
        `Dedicated resources cannot produce "${targetSummaryLabel}" with the current Tier and Recipe settings.${missingHint}`
      );
    }

    const eps = Math.min(1e-6, maxScale * 1e-7);
    const safeScale = Math.max(0, maxScale - eps);
    for (const t of targets) {
      achievedRateByItem.set(t.itemId, roundExact(maxScale * t.ratePerMin));
      pass2RhsByItem.set(t.itemId, safeScale * t.ratePerMin);
    }
  }

  // Pass 2 (or sole pass in target_output mode): minimize machine count, raw draw, and excess byproducts
  const constraints: string[] = [];
  let cIdx = 0;
  for (const itemId of itemList) {
    const terms = flowTermRows.get(itemId)!;
    const rhs = pass2RhsByItem.get(itemId) ?? 0;
    constraints.push(` c${cIdx++}: ${terms.join(' ')} = ${fmtCoeff(rhs)}`);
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
    if (bannedSet.size > 0 && validBudgets.size === 0) {
      const bannedNames = Array.from(bannedSet)
        .map((id) => profile.items[id]?.name ?? id)
        .join(', ');
      const altHint = !req.allowAlternates
        ? ' Enable "Allow Alternate Recipes" to search for alternate paths that avoid banned resources.'
        : ' No unlocked recipe path (including Alternates at this Tier) can make all targets without it.';
      throw new Error(
        `Cannot produce "${targetSummaryLabel}" without ${bannedNames}.${altHint}`
      );
    }
    // Provide a rich, actionable message when Resource Limits capped the target output
    if (mode === 'target_output' && validBudgets.size > 0) {
      const diag = solveMaxScale();
      const dCol = diag.Columns?.t_scale;
      const maxScale = dCol && 'Primal' in dCol ? dCol.Primal : 0;
      if (diag.Status === 'Optimal' && Number.isFinite(maxScale) && maxScale > 1e-4 && maxScale < 1) {
        const pct = Math.round(maxScale * 1000) / 10;
        const previewRates = targets
          .map((t) => {
            const it = profile.items[t.itemId];
            const unit = it?.form !== 'solid' ? ' m³/min' : '/min';
            return `${roundRate(t.ratePerMin * maxScale)}${unit} ${it?.name ?? t.itemId}`;
          })
          .join(', ');
        throw new Error(
          `Resource limits cannot sustain 100% of your targets — max achievable is ${pct}% (${previewRates}). Switch to "From Resources" mode to build the maximum optimal factory within these limits, or raise your resource caps.`
        );
      }
      if (strictBudget) {
        const missingRaws = getRelevantRawResourcesForTargets(
          profile,
          targetIds,
          effectiveMaxTier,
          req.allowAlternates,
          req.preferredRecipeByItem
        )
          .filter((r) => r.fromStandardPath && !validBudgets.has(r.itemId))
          .map((r) => profile.items[r.itemId]?.name ?? r.itemId);
        if (missingRaws.length > 0) {
          throw new Error(
            `Cannot produce "${targetSummaryLabel}" using only the listed resources — missing ${missingRaws.join(', ')}. Add those resources or uncheck "Restrict to listed resources only".`
          );
        }
      }
    }
    const lockedIntermediates = itemList.filter((id) => {
      if (targetSet.has(id) || rawOverrideSet.has(id) || bannedSet.has(id)) return false;
      const item = profile.items[id];
      const allProds = allProfileProducers.get(id) ?? [];
      if (!item || isNaturalRawItem(item, [], allProds, profile.machines)) return false;
      return (producersByItem.get(id) ?? []).length === 0 && allProds.length > 0;
    });
    if (lockedIntermediates.length > 0) {
      const details = lockedIntermediates.slice(0, 3).map((id) => {
        const name = profile.items[id]?.name ?? id;
        const allProds = allProfileProducers.get(id) ?? [];
        const stdProds = allProds.filter((r) => !r.isAlternate);
        const minTier = Math.min(
          ...(stdProds.length > 0 ? stdProds : allProds).map((r) => r.tier)
        );
        if (minTier > effectiveMaxTier) {
          return `"${name}" (requires Tier ${minTier})`;
        }
        if (!req.allowAlternates && stdProds.length === 0) {
          return `"${name}" (requires Alternate recipes)`;
        }
        return `"${name}"`;
      });
      throw new Error(
        `Cannot plan "${targetSummaryLabel}" because required intermediate(s) have no unlocked recipes: ${details.join(', ')}.`
      );
    }
    throw new Error(
      `Unable to plan a feasible production chain for "${targetSummaryLabel}" (solver status: ${solution.Status}).`
    );
  }

  // Extract active recipes, raw inputs, and excess byproducts using flow-aware thresholds so
  // micro-scale sub-chain machines are never truncated while degenerate HiGHS primal noise is ignored.
  const noUnderclock = Boolean(req.constraints?.noUnderclocking);
  const minTargetRate = Math.min(...targets.map((t) => achievedRateByItem.get(t.itemId) ?? t.ratePerMin));
  const flowEps = Math.min(1e-6, Math.max(1e-8, minTargetRate * 1e-7));
  const machinePrimalEps = 1e-9;

  const recipePrimalById = new Map<string, number>();
  for (const r of recipeList) {
    const col = solution.Columns?.[recipeVar.get(r.id)!];
    const val = col && 'Primal' in col ? col.Primal : 0;
    recipePrimalById.set(r.id, val > 0 && Number.isFinite(val) ? val : 0);
  }
  const rawPrimalByItem = new Map<string, number>();
  const excessPrimalByItem = new Map<string, number>();
  for (const itemId of itemList) {
    const rCol = solution.Columns?.[rawVar.get(itemId)!];
    const rVal = rCol && 'Primal' in rCol ? rCol.Primal : 0;
    rawPrimalByItem.set(itemId, rVal > 0 && Number.isFinite(rVal) ? rVal : 0);

    const eCol = solution.Columns?.[excessVar.get(itemId)!];
    const eVal = eCol && 'Primal' in eCol ? eCol.Primal : 0;
    excessPrimalByItem.set(itemId, eVal > 0 && Number.isFinite(eVal) ? eVal : 0);
  }

  const keptRecipeIds = new Set<string>();
  for (const r of recipeList) {
    const val = recipePrimalById.get(r.id) ?? 0;
    if (val > machinePrimalEps && val * getMaxRecipeRatePerMin(r) > flowEps) {
      keptRecipeIds.add(r.id);
    }
  }
  const keptRawItemIds = new Set<string>();
  for (const itemId of itemList) {
    if ((rawPrimalByItem.get(itemId) ?? 0) > flowEps) {
      keptRawItemIds.add(itemId);
    }
  }

  // Conservation guard: ensure every required input of a kept recipe has its positive LP supplier(s)
  // retained (catching sub-threshold split supplies), and drop any degenerate noise recipe whose
  // required inputs have no positive LP supplier at all.
  const supplierRecoveryEps = 1e-11;
  for (let guard = 0; guard < recipeList.length + 1; guard++) {
    let changed = false;
    for (const rId of Array.from(keptRecipeIds)) {
      const r = relevantRecipes.get(rId)!;
      for (const inp of r.inputs) {
        const hasSupplier =
          keptRawItemIds.has(inp.itemId) ||
          Array.from(keptRecipeIds).some((candId) =>
            relevantRecipes.get(candId)!.outputs.some((o) => o.itemId === inp.itemId)
          );
        if (hasSupplier) continue;

        let recovered = false;
        if ((rawPrimalByItem.get(inp.itemId) ?? 0) > supplierRecoveryEps) {
          keptRawItemIds.add(inp.itemId);
          recovered = true;
        }
        for (const cand of recipeList) {
          if (keptRecipeIds.has(cand.id)) continue;
          if (!cand.outputs.some((o) => o.itemId === inp.itemId)) continue;
          if ((recipePrimalById.get(cand.id) ?? 0) > supplierRecoveryEps) {
            keptRecipeIds.add(cand.id);
            recovered = true;
          }
        }
        if (recovered) {
          changed = true;
        } else {
          // Pure degenerate solver noise with no positive upstream supply -> prune
          keptRecipeIds.delete(rId);
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }

  const activeRecipes: Array<{ recipe: ProfileRecipe; machineCount: number }> = [];
  for (const r of recipeList) {
    if (!keptRecipeIds.has(r.id)) continue;
    const val = recipePrimalById.get(r.id) ?? 0;
    const machineCount = noUnderclock ? Math.max(1, Math.ceil(val - 1e-5)) : roundExact(val);
    if (machineCount > 0) {
      activeRecipes.push({ recipe: r, machineCount });
    }
  }

  const rawInputs: Array<{ itemId: string; ratePerMin: number; budgetPerMin?: number }> = [];
  const byproducts: Array<{ itemId: string; ratePerMin: number }> = [];
  const limitingResourceIds: string[] = [];
  for (const itemId of itemList) {
    const rVal = rawPrimalByItem.get(itemId) ?? 0;
    const budget = validBudgets.get(itemId);
    if (keptRawItemIds.has(itemId) && rVal > supplierRecoveryEps) {
      const ratePerMin = roundExact(rVal);
      rawInputs.push(budget !== undefined ? { itemId, ratePerMin, budgetPerMin: budget } : { itemId, ratePerMin });
      if (budget !== undefined && rVal >= budget * 0.999) {
        limitingResourceIds.push(itemId);
      }
    }
    const eVal = excessPrimalByItem.get(itemId) ?? 0;
    if (eVal > flowEps) {
      byproducts.push({ itemId, ratePerMin: roundExact(eVal) });
    }
  }

  // Synthesize FactoryGraph
  const nodes: FactoryNode[] = [];
  const edges: FactoryEdge[] = [];

  const sourceNodeByItem = new Map<string, SourceNode>();
  for (const raw of rawInputs) {
    const sn: SourceNode = {
      id: wid('src'),
      kind: 'source',
      position: { x: 0, y: 0 },
      itemId: raw.itemId,
      ratePerMin: raw.ratePerMin,
      ...(raw.budgetPerMin !== undefined ? { locked: true } : {}),
    };
    nodes.push(sn);
    sourceNodeByItem.set(raw.itemId, sn);
  }

  const machineNodeByRecipe = new Map<string, MachineNode>();
  for (const ar of activeRecipes) {
    const mn: MachineNode = {
      id: wid('m'),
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

  // Target Output Sinks (one 0 MW storage/demand endpoint per target item).
  // When a target item is ALSO consumed by another machine in the same factory (e.g. planning
  // both Reinforced Iron Plate AND Modular Frame together), set rateCapPerMin on the Target Sink
  // so the Splitter never starves the downstream machine!
  const targetSinkByItem = new Map<string, SinkNode>();
  for (const target of targets) {
    const alsoConsumedByMachine = activeRecipes.some((ar) =>
      ar.recipe.inputs.some((inp) => inp.itemId === target.itemId)
    );
    const achieved = achievedRateByItem.get(target.itemId) ?? target.ratePerMin;
    const sink: SinkNode = {
      id: wid('target'),
      kind: 'sink',
      position: { x: 0, y: 0 },
      label: `Target: ${profile.items[target.itemId]?.name ?? target.itemId}`,
      itemId: target.itemId,
      sinkMode: 'storage',
      ...(alsoConsumedByMachine || (noUnderclock && targets.length > 1)
        ? { rateCapPerMin: achieved }
        : {}),
    };
    nodes.push(sink);
    targetSinkByItem.set(target.itemId, sink);
  }

  // Overflow Sinks for any surplus byproducts
  const overflowSinkByItem = new Map<string, SinkNode>();
  for (const bp of byproducts) {
    const sk: SinkNode = {
      id: wid('overflow'),
      kind: 'sink',
      position: { x: 0, y: 0 },
      label: `Overflow: ${profile.items[bp.itemId]?.name ?? bp.itemId}`,
      itemId: bp.itemId,
      isOverflowSink: true,
      sinkMode: 'storage',
    };
    nodes.push(sk);
    overflowSinkByItem.set(bp.itemId, sk);
  }

  // Compute Tarjan SCCs on the active recipe-item dependency graph so cyclic loopback suppliers
  // (including multi-machine loops like Recycled Rubber/Plastic, Sulfuric Acid, and Steam) are
  // identified accurately rather than conflating `kind === 'machine'` with `isRecycled`.
  const depNodeIds: string[] = [
    ...activeRecipes.map((ar) => `rec:${ar.recipe.id}`),
    ...itemList.map((itemId) => `item:${itemId}`),
  ];
  const depEdges: Array<{ source: string; target: string }> = [];
  for (const ar of activeRecipes) {
    const recKey = `rec:${ar.recipe.id}`;
    const seenOut = new Set<string>();
    for (const out of ar.recipe.outputs) {
      if (seenOut.has(out.itemId)) continue;
      seenOut.add(out.itemId);
      depEdges.push({ source: recKey, target: `item:${out.itemId}` });
    }
    const seenIn = new Set<string>();
    for (const inp of ar.recipe.inputs) {
      if (seenIn.has(inp.itemId)) continue;
      seenIn.add(inp.itemId);
      depEdges.push({ source: `item:${inp.itemId}`, target: recKey });
    }
  }
  const { nodeToScc: depNodeToScc } = computeTarjanSccs(depNodeIds, depEdges);

  // Wire per item cleanly (inserting Priority Merger for cyclic loopback merges and byproduct+raw
  // merges, and inserting Splitter when a single producer feeds multiple consumers!)
  for (const itemId of itemList) {
    const itemScc = depNodeToScc.get(`item:${itemId}`);
    const suppliers: Array<{
      nodeId: string;
      handle?: string;
      isCyclic: boolean;
      isSource: boolean;
    }> = [];
    const consumers: Array<{ nodeId: string; handle?: string }> = [];

    const src = sourceNodeByItem.get(itemId);
    if (src) {
      suppliers.push({ nodeId: src.id, handle: 'out-source', isCyclic: false, isSource: true });
    }
    for (const ar of activeRecipes) {
      if (ar.recipe.outputs.some((o) => o.itemId === itemId)) {
        const recScc = depNodeToScc.get(`rec:${ar.recipe.id}`);
        suppliers.push({
          nodeId: machineNodeByRecipe.get(ar.recipe.id)!.id,
          handle: `out-${itemId}`,
          isCyclic: itemScc !== undefined && recScc === itemScc,
          isSource: false,
        });
      }
      if (ar.recipe.inputs.some((i) => i.itemId === itemId)) {
        consumers.push({
          nodeId: machineNodeByRecipe.get(ar.recipe.id)!.id,
          handle: `in-${itemId}`,
        });
      }
    }
    const tSink = targetSinkByItem.get(itemId);
    if (tSink) {
      consumers.push({ nodeId: tSink.id, handle: 'in-sink' });
    }
    const ovSink = overflowSinkByItem.get(itemId);
    if (ovSink) {
      consumers.push({ nodeId: ovSink.id, handle: 'in-sink' });
    }

    if (suppliers.length === 0 || consumers.length === 0) continue;

    // Step A: Combine multiple suppliers.
    // Enforce strict priority ordering:
    //   1. Cyclic (SCC loopback) machine suppliers -> highest priority (prevents loop deadlock)
    //   2. Acyclic machine suppliers -> drain crafted/byproduct outputs before pulling raw sources
    //   3. Raw SourceNodes -> lowest priority (top-up remaining deficit)
    // Pure single-tier merges (e.g. acyclic blended recipes) use cascading 3-way regular Mergers.
    let feedNodeId: string;
    let feedHandle: string | undefined;

    const cascadeMergers = (
      inputs: Array<{ nodeId: string; handle?: string }>
    ): { nodeId: string; handle?: string } => {
      if (inputs.length === 1) return inputs[0];
      let remaining = [...inputs];
      while (remaining.length > 1) {
        const batch = remaining.slice(0, 3);
        const rest = remaining.slice(3);
        const mId = wid('mg');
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
            id: wid('e'),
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

    const createPriorityMerger = (
      primaryFeed: { nodeId: string; handle?: string },
      secondaryFeed: { nodeId: string; handle?: string }
    ): { nodeId: string; handle: string } => {
      const pmId = wid('pm');
      const primaryEdgeId = wid('e');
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
        id: wid('e'),
        source: secondaryFeed.nodeId,
        sourceHandle: secondaryFeed.handle,
        target: pmId,
        targetHandle: 'in-secondary',
        priority: 'secondary',
        itemId,
      });
      return { nodeId: pmId, handle: 'out-0' };
    };

    if (suppliers.length === 1) {
      feedNodeId = suppliers[0].nodeId;
      feedHandle = suppliers[0].handle;
    } else {
      const cyclicSups = suppliers.filter((s) => s.isCyclic);
      const acyclicMachineSups = suppliers.filter((s) => !s.isCyclic && !s.isSource);
      const rawSups = suppliers.filter((s) => s.isSource);

      const acyclicFeed =
        acyclicMachineSups.length > 0 && rawSups.length > 0
          ? createPriorityMerger(cascadeMergers(acyclicMachineSups), cascadeMergers(rawSups))
          : acyclicMachineSups.length > 0
            ? cascadeMergers(acyclicMachineSups)
            : rawSups.length > 0
              ? cascadeMergers(rawSups)
              : null;

      if (cyclicSups.length > 0 && acyclicFeed) {
        const merged = createPriorityMerger(cascadeMergers(cyclicSups), acyclicFeed);
        feedNodeId = merged.nodeId;
        feedHandle = merged.handle;
      } else if (cyclicSups.length > 0) {
        const merged = cascadeMergers(cyclicSups);
        feedNodeId = merged.nodeId;
        feedHandle = merged.handle;
      } else if (acyclicFeed) {
        feedNodeId = acyclicFeed.nodeId;
        feedHandle = acyclicFeed.handle;
      } else {
        const merged = cascadeMergers(suppliers);
        feedNodeId = merged.nodeId;
        feedHandle = merged.handle;
      }
    }

    // Step B: Fan out to consumers (cascade 3-way Splitters so no splitter ever exceeds 3 output ports!)
    if (consumers.length === 1) {
      edges.push({
        id: wid('e'),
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
        const spId = wid('sp');
        const sp: SplitterNode = {
          id: spId,
          kind: 'splitter',
          position: { x: 0, y: 0 },
          label: 'Splitter',
          itemId,
        };
        nodes.push(sp);
        edges.push({
          id: wid('e'),
          source: curSourceId,
          sourceHandle: curSourceHandle,
          target: spId,
          targetHandle: 'in-0',
          itemId,
        });

        if (remaining.length <= 3) {
          remaining.forEach((con, idx) => {
            edges.push({
              id: wid('e'),
              source: spId,
              sourceHandle: `out-${idx}`,
              target: con.nodeId,
              targetHandle: con.handle,
              itemId,
            });
          });
          remaining = [];
        } else {
          // Attach 2 consumers on out-0 and out-1, and cascade remaining consumers via out-2
          for (let idx = 0; idx < 2; idx++) {
            const con = remaining[idx];
            edges.push({
              id: wid('e'),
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
  for (const e of edges) {
    g.setEdge(e.source, e.target);
  }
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

  return {
    graph: { nodes, edges },
    summary: {
      mode,
      targetItemId: primaryTarget.itemId,
      targetRatePerMin: achievedRateByItem.get(primaryTarget.itemId) ?? primaryTarget.ratePerMin,
      targetOutputs: targets.map((t) => ({
        itemId: t.itemId,
        ratePerMin: achievedRateByItem.get(t.itemId) ?? t.ratePerMin,
        requestedRatePerMin: t.ratePerMin,
      })),
      selectedRecipes: activeRecipes.map((ar) => ({
        recipeId: ar.recipe.id,
        machineCount: ar.machineCount,
      })),
      rawInputs,
      byproducts,
      limitingResourceIds,
      bannedResourceIds: Array.from(bannedSet),
    },
  };
}
