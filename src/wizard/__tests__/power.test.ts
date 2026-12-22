import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModProfile, ModProfileId } from '../../types/profile';
import { listPowerRecipes, planPowerSetup } from '../powerPlanner';
import { solveFactoryGraph } from '../../solver/engine';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../../public');

function loadProfile(id: ModProfileId): ModProfile {
  return JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DIR, 'profiles', id, 'profile.json'), 'utf-8')
  ) as ModProfile;
}

function findRecipeByName(profile: ModProfile, name: string) {
  const rec = Object.values(profile.recipes).find(
    (r) => r.name.toLowerCase() === name.toLowerCase()
  );
  if (!rec) throw new Error(`Recipe "${name}" not found in ${profile.id}`);
  return rec;
}

describe('Power Setup Planner', () => {
  it('Vanilla: plans a 300 MW coal setup with the full coal + water supply and solves cleanly', async () => {
    const vanilla = loadProfile('vanilla');
    const coal = findRecipeByName(vanilla, 'Coal Power Generation');

    const plan = await planPowerSetup(vanilla, {
      generatorRecipeId: coal.id,
      targetMW: 300,
      maxTier: 4,
      allowAlternates: false,
    });

    expect(plan.summary.generatorCount).toBe(4);
    expect(plan.summary.actualMW).toBe(300);
    expect(plan.summary.fuelInputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemId: 'coal', ratePerMin: 60 }),
        expect.objectContaining({ itemId: 'water', ratePerMin: 180 }),
      ])
    );
    expect(plan.summary.rawInputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemId: 'coal', ratePerMin: 60 }),
        expect.objectContaining({ itemId: 'water', ratePerMin: 180 }),
      ])
    );
    expect(plan.graph.nodes.every((n) => Number.isFinite(n.position.x))).toBe(true);

    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');
    expect(solved.power.generatedMW).toBeCloseTo(300, 2);
    const genNode = plan.graph.nodes.find((n) => n.kind === 'machine' && n.recipeId === coal.id);
    expect(genNode).toBeDefined();
    expect(solved.nodes[genNode!.id].inputRates['coal']).toBeCloseTo(60, 2);
    expect(solved.nodes[genNode!.id].inputRates['water']).toBeCloseTo(180, 2);
  });

  it('Vanilla: plans a 500 MW Fuel Generator setup including the refinery fuel chain', async () => {
    const vanilla = loadProfile('vanilla');
    const fuel = findRecipeByName(vanilla, 'Fuel Power Generation');

    const plan = await planPowerSetup(vanilla, {
      generatorRecipeId: fuel.id,
      targetMW: 500,
      maxTier: 8,
      allowAlternates: false,
    });

    expect(plan.summary.generatorCount).toBe(2);
    expect(plan.summary.actualMW).toBe(500);
    expect(plan.summary.fuelInputs[0]).toMatchObject({ itemId: 'fuel' });
    expect(plan.summary.rawInputs.some((r) => r.itemId === 'crude_oil')).toBe(true);
    expect(plan.summary.estimatedFuelChainMW).toBeGreaterThan(0);

    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');
    expect(solved.power.generatedMW).toBeCloseTo(500, 2);
    expect(solved.power.consumedAvgMW).toBeGreaterThan(0);
  });

  it('Honors whole-machine constraint (no underclocking) and rounds generator count up', async () => {
    const vanilla = loadProfile('vanilla');
    const coal = findRecipeByName(vanilla, 'Coal Power Generation');

    const plan = await planPowerSetup(vanilla, {
      generatorRecipeId: coal.id,
      targetMW: 100,
      maxTier: 4,
      allowAlternates: false,
      constraints: { noUnderclocking: true, noOverclocking: false, noSomersloops: false },
    });

    expect(plan.summary.generatorCount).toBe(2);
    expect(plan.summary.actualMW).toBe(150);
    expect(Number.isInteger(plan.summary.generatorCount)).toBe(true);
  });

  it('SF+: plans a fuel-free Solar Panel setup with only generator nodes', async () => {
    const sf = loadProfile('sf_plus');
    const solar = findRecipeByName(sf, 'Solar Panel Mk.1 Power');

    const plan = await planPowerSetup(sf, {
      generatorRecipeId: solar.id,
      targetMW: 150,
      maxTier: 10,
      allowAlternates: false,
    });

    expect(plan.summary.generatorCount).toBe(5);
    expect(plan.summary.fuelFree).toBe(true);
    expect(plan.summary.rawInputs).toHaveLength(0);
    expect(plan.graph.nodes).toHaveLength(1);
    expect(plan.graph.nodes[0]).toMatchObject({ kind: 'machine', recipeId: solar.id });

    const solved = await solveFactoryGraph(plan.graph, sf);
    expect(solved.status).toBe('optimal');
    expect(solved.power.generatedMW).toBeCloseTo(150, 2);
  });

  it('Lists only unlocked generator recipes and rejects alternates when alternates are off', async () => {
    const vanilla = loadProfile('vanilla');
    const unlocked = listPowerRecipes(vanilla, 3, false);
    expect(unlocked.some((r) => r.name === 'Coal Power Generation')).toBe(true);
    expect(unlocked.some((r) => r.name === 'Fuel Power Generation')).toBe(false);
    expect(unlocked.every((r) => !r.isAlternate)).toBe(true);

    const turbofuel = findRecipeByName(vanilla, 'Turbofuel Power Generation');
    await expect(
      planPowerSetup(vanilla, {
        generatorRecipeId: turbofuel.id,
        targetMW: 250,
        maxTier: 8,
        allowAlternates: false,
      })
    ).rejects.toThrow(/Alternate/);
  });
});
