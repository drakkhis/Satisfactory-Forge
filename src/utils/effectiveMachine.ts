import {
  getNodePeakPurityMultiplier,
  getNodePurityMultiplier,
  getPurityCountsTotal,
  isMixedPurityCluster,
  type MachineNode,
} from '../types/graph';
import type { ModProfile, ProfileMachine, ProfileRecipe } from '../types/profile';
import type { PlannerConstraints } from '../types/plannerConstraints';

/**
 * Single source of truth for "what does this machine node actually do?"
 * Solver, Layout Compiler, Wizard, canvas nodes, Quick-Connect, and Building Settings
 * all resolve clock, Somersloop, and purity multipliers through this module so a new
 * rule only has to be added in one place.
 */

export const MIN_OVERCLOCK = 0.01;
export const MAX_OVERCLOCK = 2.5;
/** Satisfactory 1.0+ power exponent for clock speed: MW scales with clock^log2(2.5) ≈ clock^1.3219. */
export const OVERCLOCK_POWER_EXPONENT = Math.log2(2.5);

export type ConstraintsLike = Partial<PlannerConstraints> | null | undefined;

export function getClockBounds(c?: ConstraintsLike): { min: number; max: number } {
  return {
    min: c?.noUnderclocking ? 1.0 : MIN_OVERCLOCK,
    max: c?.noOverclocking ? 1.0 : MAX_OVERCLOCK,
  };
}

export function clampOverclock(overclock: number, c?: ConstraintsLike): number {
  const { min, max } = getClockBounds(c);
  const raw = Number.isFinite(overclock) && overclock > 0 ? overclock : 1.0;
  return Math.max(min, Math.min(max, raw));
}

export interface SloopMultipliers {
  slots: number;
  inserted: number;
  ratio: number;
  /** 1x .. 2x output */
  outputMult: number;
  /** (1 + ratio)^2 -> 1x .. 4x power */
  powerMult: number;
}

export function getSloopMultipliers(
  somersloops: number | undefined,
  machine: Pick<ProfileMachine, 'somersloopSlots'> | null | undefined,
  c?: ConstraintsLike
): SloopMultipliers {
  const slots = c?.noSomersloops ? 0 : Math.max(0, machine?.somersloopSlots ?? 0);
  const inserted = Math.max(0, Math.min(slots, Math.floor(somersloops || 0)));
  const ratio = slots > 0 ? inserted / slots : 0;
  return {
    slots,
    inserted,
    ratio,
    outputMult: 1 + ratio,
    powerMult: (1 + ratio) * (1 + ratio),
  };
}

export interface EffectiveMachine {
  recipe: ProfileRecipe;
  machine: ProfileMachine;
  /** Stored machine count (auto-scaled count is applied by the caller when relevant). */
  machineCount: number;
  /** Clock after planner constraints (0.01..2.5, or locked to 1.0 bounds). */
  clock: number;
  /** Somersloops actually applied (0 when constraints disable them). */
  somersloops: number;
  /** Available Somersloop slots after constraints. */
  sloopSlots: number;
  sloopOutputMult: number;
  sloopPowerMult: number;
  /** Average per-machine purity multiplier (weighted for mixed-purity clusters). */
  purityMult: number;
  /** Peak per-machine purity multiplier (max tier present in a mixed-purity cluster). */
  peakPurityMult: number;
  /** True when the node uses an explicit mixed-purity breakdown (`purityCounts`). */
  isMixedPurity: boolean;
  /** sloopOutputMult x purityMult */
  outputMult: number;
  /** sloopOutputMult x peakPurityMult (for per-machine belt cap checks) */
  peakOutputMult: number;
}

export function resolveEffectiveMachine(
  node: Pick<MachineNode, 'recipeId' | 'machineCount' | 'overclock' | 'somersloops' | 'purity' | 'purityCounts'>,
  profile: ModProfile,
  c?: ConstraintsLike
): EffectiveMachine | null {
  const recipe = profile.recipes[node.recipeId];
  const machine = recipe ? profile.machines[recipe.machineId] : undefined;
  if (!recipe || !machine) return null;
  const sloop = getSloopMultipliers(node.somersloops, machine, c);
  const isMixedPurity = isMixedPurityCluster(node, machine);
  const purityMult = getNodePurityMultiplier(node, machine);
  const peakPurityMult = getNodePeakPurityMultiplier(node, machine);
  const machineCount = isMixedPurity
    ? getPurityCountsTotal(node.purityCounts)
    : Math.max(0, node.machineCount || 0);
  return {
    recipe,
    machine,
    machineCount,
    clock: clampOverclock(node.overclock || 1, c),
    somersloops: sloop.inserted,
    sloopSlots: sloop.slots,
    sloopOutputMult: sloop.outputMult,
    sloopPowerMult: sloop.powerMult,
    purityMult,
    peakPurityMult,
    isMixedPurity,
    outputMult: sloop.outputMult * purityMult,
    peakOutputMult: sloop.outputMult * peakPurityMult,
  };
}

/** items (or m³) per minute for one machine at 100% clock, before multipliers. */
export function baseRatePerMin(amount: number, durationSec: number): number {
  return durationSec > 0 ? (amount / durationSec) * 60 : 0;
}

/** Input rate per minute for `count` machines of this effective node. */
export function effectiveInputRate(
  eff: EffectiveMachine,
  itemId: string,
  count: number = eff.machineCount
): number {
  let totalAmount = 0;
  for (const inp of eff.recipe.inputs) {
    if (inp.itemId === itemId) totalAmount += inp.amount;
  }
  if (totalAmount <= 0) return 0;
  return baseRatePerMin(totalAmount, eff.recipe.durationSec) * count * eff.clock;
}

/** Output rate per minute (incl. Somersloop + purity) for `count` machines of this effective node. */
export function effectiveOutputRate(
  eff: EffectiveMachine,
  itemId: string,
  count: number = eff.machineCount
): number {
  let totalAmount = 0;
  for (const out of eff.recipe.outputs) {
    if (out.itemId === itemId) totalAmount += out.amount;
  }
  if (totalAmount <= 0) return 0;
  return baseRatePerMin(totalAmount, eff.recipe.durationSec) * count * eff.clock * eff.outputMult;
}

/**
 * Returns a copy of a MachineNode with constraints baked in (clamped clock, zeroed sloops),
 * or the same object when nothing changes. Used by the solver right after graph flattening.
 */
export function normalizeMachineNode<
  T extends Pick<MachineNode, 'overclock' | 'somersloops'> & Partial<Pick<MachineNode, 'machineCount' | 'purityCounts'>>,
>(node: T, c?: ConstraintsLike): T {
  const mixedTotal = getPurityCountsTotal(node.purityCounts);
  const targetCount = mixedTotal > 0 ? mixedTotal : node.machineCount;
  const hasConstraints = Boolean(c && (c.noUnderclocking || c.noOverclocking || c.noSomersloops));
  const overclock = hasConstraints ? clampOverclock(node.overclock || 1, c) : node.overclock;
  const somersloops = hasConstraints && c?.noSomersloops ? 0 : node.somersloops;
  if (
    overclock === node.overclock &&
    somersloops === node.somersloops &&
    targetCount === node.machineCount
  ) {
    return node;
  }
  return {
    ...node,
    overclock,
    somersloops,
    ...(targetCount !== undefined ? { machineCount: targetCount } : {}),
  };
}
