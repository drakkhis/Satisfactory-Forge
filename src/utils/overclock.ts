import type { MachineNode, PurityNodeCounts, ResourceNodePurity } from '../types/graph';
import type { ProfileMachine, ProfileRecipe } from '../types/profile';
import { getNodePurityMultiplier, getPurityCountsTotal, isMixedPurityCluster } from '../types/graph';
import {
  clampOverclock,
  getClockBounds,
  getSloopMultipliers,
  MAX_OVERCLOCK,
  MIN_OVERCLOCK,
  type ConstraintsLike,
} from './effectiveMachine';

export { clampOverclock, getClockBounds, MAX_OVERCLOCK, MIN_OVERCLOCK };
/** @deprecated use PlannerConstraints / ConstraintsLike from effectiveMachine */
export type ClockConstraints = NonNullable<ConstraintsLike>;

export function getRecipeOutputRatePerMachineAt100(
  recipe: ProfileRecipe,
  machine: ProfileMachine | undefined,
  itemId: string,
  somersloops: number,
  purity?: ResourceNodePurity,
  rules?: ConstraintsLike,
  purityCounts?: PurityNodeCounts
): number {
  if (recipe.durationSec <= 0) return 0;
  let totalAmount = 0;
  for (const out of recipe.outputs) {
    if (out.itemId === itemId) totalAmount += out.amount;
  }
  if (totalAmount <= 0) return 0;
  const sloopOutMult = getSloopMultipliers(somersloops, machine, rules).outputMult;
  const purityMult = getNodePurityMultiplier({ purity, purityCounts }, machine);
  return (totalAmount / recipe.durationSec) * 60 * sloopOutMult * purityMult;
}

/**
 * Given a desired total output rate/min for a specific output item on a MachineNode,
 * calculates the exact overclock (clamped to active rules, default 1%..250%).
 * If the desired rate exceeds max clock on the current machineCount and `autoScaleMachines` is true,
 * scales machineCount up to the minimum integer machines needed and distributes the clock evenly.
 */
export function computeOverclockForTargetOutput(
  node: MachineNode,
  recipe: ProfileRecipe,
  machine: ProfileMachine | undefined,
  outputItemId: string,
  targetRatePerMin: number,
  autoScaleMachines = true,
  rules?: ConstraintsLike
): { machineCount: number; overclock: number } {
  const base100 = getRecipeOutputRatePerMachineAt100(
    recipe,
    machine,
    outputItemId,
    node.somersloops,
    node.purity,
    rules,
    node.purityCounts
  );
  const fixedMixed = isMixedPurityCluster(node, machine);
  const effectiveMachineCount = fixedMixed
    ? getPurityCountsTotal(node.purityCounts)
    : node.machineCount;
  if (base100 <= 0 || !Number.isFinite(targetRatePerMin) || targetRatePerMin <= 0) {
    return {
      machineCount: effectiveMachineCount,
      overclock: clampOverclock(node.overclock, rules),
    };
  }

  const { min: minOc, max: maxOc } = getClockBounds(rules);
  let count = Math.max(0.1, effectiveMachineCount || 1);
  if (rules?.noUnderclocking) {
    count = Math.max(1, Math.ceil(count - 1e-6));
  }
  let oc = targetRatePerMin / (base100 * count);

  const canScaleMachines = autoScaleMachines && !fixedMixed;
  if (oc > maxOc && canScaleMachines) {
    count = Math.max(1, Math.ceil(targetRatePerMin / (base100 * maxOc) - 1e-9));
    oc = targetRatePerMin / (base100 * count);
  } else if (oc < minOc && canScaleMachines && rules?.noUnderclocking) {
    // Reduce excess machines so we meet the target without underclocking below 100%
    count = Math.max(1, Math.ceil(targetRatePerMin / (base100 * maxOc) - 1e-9));
    oc = targetRatePerMin / (base100 * count);
  }

  const clampedOc = Math.max(minOc, Math.min(maxOc, oc));
  // Preserve 6 decimal places so rational rates like 133.3333% solve cleanly
  const roundedOc = Math.round(clampedOc * 1_000_000) / 1_000_000;
  return { machineCount: count, overclock: roundedOc };
}

/**
 * Keeps clock speed at 100% (1.0) and sets machineCount to match the exact target output rate
 * (or rounds up to whole physical machines when `noUnderclocking` is enabled).
 */
export function computeMachinesAt100ForTargetOutput(
  node: MachineNode,
  recipe: ProfileRecipe,
  machine: ProfileMachine | undefined,
  outputItemId: string,
  targetRatePerMin: number,
  rules?: ConstraintsLike
): { machineCount: number; overclock: number } {
  const base100 = getRecipeOutputRatePerMachineAt100(
    recipe,
    machine,
    outputItemId,
    node.somersloops,
    node.purity,
    rules,
    node.purityCounts
  );
  if (base100 <= 0 || !Number.isFinite(targetRatePerMin) || targetRatePerMin <= 0) {
    return { machineCount: node.machineCount, overclock: clampOverclock(node.overclock, rules) };
  }
  const rawCount = targetRatePerMin / base100;
  const machineCount = rules?.noUnderclocking
    ? Math.max(1, Math.ceil(rawCount - 1e-6))
    : Math.max(0.01, Math.round(rawCount * 10000) / 10000);
  return { machineCount, overclock: 1.0 };
}

/**
 * Rounds fractional machineCount up to whole physical machines and underclocks them evenly
 * to keep the exact same total throughput at lower total MW (via overclock^1.3219).
 * When `noUnderclocking` is active, rounds up to whole physical machines at 100% instead.
 */
export function roundUpAndUnderclock(
  machineCount: number,
  overclock: number,
  rules?: ConstraintsLike
): { machineCount: number; overclock: number } {
  const effOc = clampOverclock(overclock || 1, rules);
  const totalSpeed = Math.max(0.01, (machineCount || 1) * effOc);
  const minMachinesAt100 = Math.max(1, Math.ceil(totalSpeed - 1e-6));
  if (rules?.noUnderclocking) {
    return {
      machineCount: minMachinesAt100,
      overclock: 1.0,
    };
  }
  const newOc = clampOverclock(totalSpeed / minMachinesAt100, rules);
  return {
    machineCount: minMachinesAt100,
    overclock: Math.round(newOc * 1_000_000) / 1_000_000,
  };
}

/**
 * Satisfactory Power Shard count required per machine at a given overclock multiplier.
 */
export function powerShardsPerMachine(overclock: number): number {
  if (overclock <= 1.0 + 1e-6) return 0;
  if (overclock <= 1.5 + 1e-6) return 1;
  if (overclock <= 2.0 + 1e-6) return 2;
  return 3;
}

