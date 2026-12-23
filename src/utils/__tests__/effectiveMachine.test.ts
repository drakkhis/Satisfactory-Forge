import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MachineNode } from '../../types/graph';
import type { ModProfile } from '../../types/profile';
import {
  clampOverclock,
  effectiveInputRate,
  effectiveOutputRate,
  getClockBounds,
  normalizeMachineNode,
  resolveEffectiveMachine,
} from '../effectiveMachine';

const vanilla = JSON.parse(
  fs.readFileSync(
    path.resolve(import.meta.dirname, '../../../public/profiles/vanilla/profile.json'),
    'utf-8'
  )
) as ModProfile;

function node(recipeName: string, patch: Partial<MachineNode> = {}): MachineNode {
  const rec = Object.values(vanilla.recipes).find((r) => r.name === recipeName)!;
  return {
    id: 'n',
    kind: 'machine',
    position: { x: 0, y: 0 },
    recipeId: rec.id,
    machineCount: 2,
    overclock: 1.5,
    somersloops: 1,
    ...patch,
  };
}

describe('resolveEffectiveMachine (single source of truth for clock / sloop / purity)', () => {
  it('clamps clocks to default and constraint bounds', () => {
    expect(getClockBounds()).toEqual({ min: 0.01, max: 2.5 });
    expect(clampOverclock(9)).toBe(2.5);
    expect(clampOverclock(0.5, { noUnderclocking: true })).toBe(1);
    expect(clampOverclock(2, { noOverclocking: true })).toBe(1);
    expect(clampOverclock(Number.NaN)).toBe(1);
  });

  it('combines clock, Somersloop, and purity multipliers and respects constraints', () => {
    // Iron Plate: 30 ingot -> 20 plate per min @ 100%; Constructor has 1 sloop slot
    const n = node('Iron Plate');
    const eff = resolveEffectiveMachine(n, vanilla)!;
    expect(eff.clock).toBe(1.5);
    expect(eff.sloopOutputMult).toBe(2);
    expect(eff.sloopPowerMult).toBe(4);
    const plate = eff.recipe.outputs[0].itemId;
    const ingot = eff.recipe.inputs[0].itemId;
    expect(effectiveOutputRate(eff, plate)).toBeCloseTo(20 * 2 * 1.5 * 2, 6); // 120
    expect(effectiveInputRate(eff, ingot)).toBeCloseTo(30 * 2 * 1.5, 6); // 90

    const strict = resolveEffectiveMachine(n, vanilla, {
      noOverclocking: true,
      noSomersloops: true,
    })!;
    expect(strict.clock).toBe(1);
    expect(strict.sloopOutputMult).toBe(1);
    expect(strict.sloopSlots).toBe(0);
    expect(effectiveOutputRate(strict, plate)).toBeCloseTo(40, 6);
  });

  it('applies node purity only for purity-capable extractors', () => {
    const miner = resolveEffectiveMachine(
      { ...node('Extract Iron Ore (Miner Mk.1)', { somersloops: 0, overclock: 1, machineCount: 1 }), purity: 'pure' },
      vanilla
    )!;
    expect(miner.purityMult).toBe(2);
    expect(effectiveOutputRate(miner, miner.recipe.outputs[0].itemId)).toBeCloseTo(120, 6);

    const plate = resolveEffectiveMachine({ ...node('Iron Plate'), purity: 'pure' }, vanilla)!;
    expect(plate.purityMult).toBe(1);
    expect(plate.isMixedPurity).toBe(false);
  });

  it('resolves mixed-purity extractor clusters with exact physical count, weighted average & peak multiplier', () => {
    // 1 Pure (240/m) + 2 Normal (120/m each) on Miner Mk.2 @ 100% -> 3 physical miners, 480/m total
    const mixed = resolveEffectiveMachine(
      {
        ...node('Extract Iron Ore (Miner Mk.2)', { somersloops: 0, overclock: 1, machineCount: 1 }),
        purityCounts: { impure: 0, normal: 2, pure: 1 },
      },
      vanilla
    )!;
    expect(mixed.isMixedPurity).toBe(true);
    expect(mixed.machineCount).toBe(3);
    expect(mixed.purityMult).toBeCloseTo(4 / 3, 6);
    expect(mixed.peakPurityMult).toBe(2);
    expect(effectiveOutputRate(mixed, mixed.recipe.outputs[0].itemId)).toBeCloseTo(480, 6);

    // Non-extractor ignores purityCounts
    const constructorMixed = resolveEffectiveMachine(
      {
        ...node('Iron Plate', { somersloops: 0, overclock: 1, machineCount: 2 }),
        purityCounts: { impure: 1, normal: 2, pure: 1 },
      },
      vanilla
    )!;
    expect(constructorMixed.isMixedPurity).toBe(false);
    expect(constructorMixed.machineCount).toBe(2);
    expect(constructorMixed.purityMult).toBe(1);
    expect(constructorMixed.peakPurityMult).toBe(1);
  });

  it('normalizeMachineNode returns the same object when nothing changes', () => {
    const n = node('Iron Plate', { overclock: 1, somersloops: 0 });
    expect(normalizeMachineNode(n, { noUnderclocking: true })).toBe(n);
    const changed = normalizeMachineNode(node('Iron Plate'), { noSomersloops: true, noOverclocking: true });
    expect(changed.overclock).toBe(1);
    expect(changed.somersloops).toBe(0);
  });

  it('H2: aggregates duplicate itemId entries in recipe inputs and outputs instead of stopping at .find()', () => {
    const dupProfile: ModProfile = {
      ...vanilla,
      recipes: {
        ...vanilla.recipes,
        dup_test_recipe: {
          id: 'dup_test_recipe',
          name: 'Duplicate IO Test',
          machineId: 'constructor',
          durationSec: 6,
          isAlternate: false,
          tier: 0,
          inputs: [
            { itemId: 'iron_ingot', amount: 1 },
            { itemId: 'iron_ingot', amount: 2 },
          ],
          outputs: [
            { itemId: 'iron_plate', amount: 15 },
            { itemId: 'iron_plate', amount: 15 },
          ],
        },
      },
    };
    const eff = resolveEffectiveMachine(
      { recipeId: 'dup_test_recipe', machineCount: 1, overclock: 1, somersloops: 0 },
      dupProfile
    )!;
    expect(effectiveInputRate(eff, 'iron_ingot')).toBeCloseTo(30, 6);
    expect(effectiveOutputRate(eff, 'iron_plate')).toBeCloseTo(300, 6);
  });
});
