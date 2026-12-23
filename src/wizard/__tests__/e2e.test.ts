import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModProfile, ModProfileId } from '../../types/profile';
import { getRelevantRawResources, planProductionChain } from '../planner';
import { solveFactoryGraph } from '../../solver/engine';
import { applyInsertOverflowSink, applyInsertPriorityMerger } from '../../solver/fixes';
import { buildDeadlockDemoGraph, useFactoryStore } from '../../store/factoryStore';
import type { MachineNode, SourceNode } from '../../types/graph';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../../public');

function loadProfile(id: ModProfileId): ModProfile {
  return JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DIR, 'profiles', id, 'profile.json'), 'utf-8')
  ) as ModProfile;
}

function findItem(profile: ModProfile, name: string) {
  const it = Object.values(profile.items).find(
    (x) =>
      x.name.toLowerCase() === name.toLowerCase() ||
      x.aliases?.some((a) => a.toLowerCase() === name.toLowerCase())
  );
  if (!it) throw new Error(`Item "${name}" not found in ${profile.id}`);
  return it;
}

describe('Phase 4 Hard Gate: E2E Wizard Generation & Deadlock 1-Click Fixes across all 4 Mod Profiles', () => {
  it('Vanilla: Auto-Expands Reinforced Iron Plate (30/min) and solves cleanly in Flow Simulator', async () => {
    const vanilla = loadProfile('vanilla');
    const rip = findItem(vanilla, 'Reinforced Iron Plate');

    const plan = await planProductionChain(vanilla, {
      targetItemId: rip.id,
      targetRatePerMin: 30,
      maxTier: 4,
      allowAlternates: false,
    });

    expect(plan.summary.selectedRecipes.length).toBeGreaterThanOrEqual(3);
    expect(plan.summary.rawInputs.length).toBeGreaterThanOrEqual(1);
    expect(plan.graph.nodes.every((n) => Number.isFinite(n.position.x) && Number.isFinite(n.position.y))).toBe(true);

    // Drop Wizard graph directly into Flow Simulator and verify exact 30/min target output!
    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(targetSink).toBeDefined();
    expect(solved.nodes[targetSink!.id].inputRates[rip.id]).toBeCloseTo(30, 3);
    expect(solved.bom.length).toBeGreaterThan(0);
    expect(solved.power.consumedAvgMW).toBeGreaterThan(0);
  });

  it('SF+: Auto-Expands Reinforced Iron Plate (15/min) through SF+ metallurgy chain and solves cleanly', async () => {
    const sf = loadProfile('sf_plus');
    const rip = findItem(sf, 'Reinforced Iron Plate');

    const plan = await planProductionChain(sf, {
      targetItemId: rip.id,
      targetRatePerMin: 15,
      maxTier: 6,
      allowAlternates: false,
    });

    expect(plan.summary.selectedRecipes.length).toBeGreaterThanOrEqual(2);
    const solved = await solveFactoryGraph(plan.graph, sf);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(targetSink).toBeDefined();
    expect(solved.nodes[targetSink!.id].inputRates[rip.id]).toBeCloseTo(15, 2);
  });

  it('PEP: Auto-Expands Cooked Science (10/min) and solves cleanly in Flow Simulator', async () => {
    const pep = loadProfile('pep');
    const science = findItem(pep, 'Cooked Science');

    const plan = await planProductionChain(pep, {
      targetItemId: science.id,
      targetRatePerMin: 10,
      maxTier: 3,
      allowAlternates: false,
    });

    expect(plan.summary.selectedRecipes.length).toBeGreaterThanOrEqual(3);
    const solved = await solveFactoryGraph(plan.graph, pep);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(targetSink).toBeDefined();
    expect(solved.nodes[targetSink!.id].inputRates[science.id]).toBeCloseTo(10, 2);
  });

  it('FantisFactory: Auto-Expands via bilingual alias ("Reinforced Iron Plate" -> Riveted Iron Plate) & solves cleanly', async () => {
    const ff = loadProfile('fantisfactory');
    const rip = findItem(ff, 'Reinforced Iron Plate'); // Bilingual lookup!
    expect(rip.name).toBe('Riveted Iron Plate');

    const plan = await planProductionChain(ff, {
      targetItemId: rip.id,
      targetRatePerMin: 20,
      maxTier: 4,
      allowAlternates: false,
    });

    expect(plan.summary.selectedRecipes.length).toBeGreaterThanOrEqual(3);
    const solved = await solveFactoryGraph(plan.graph, ff);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(targetSink).toBeDefined();
    expect(solved.nodes[targetSink!.id].inputRates[rip.id]).toBeCloseTo(20, 2);
  });

  it('Deadlock Inspector 1-Click Fix resolves cyclic deadlock across all 4 standalone profiles', async () => {
    for (const id of ['vanilla', 'sf_plus', 'pep', 'fantisfactory'] as ModProfileId[]) {
      const profile = loadProfile(id);
      const demo = buildDeadlockDemoGraph(profile);

      const before = await solveFactoryGraph(demo, profile);
      const deadlockDiag = Object.values(before.diagnosticsByEdge)
        .flat()
        .find((d) => d.code === 'CYCLIC_DEADLOCK' && d.suggestedFix);

      expect(deadlockDiag, `Missing CYCLIC_DEADLOCK diagnostic for ${id}`).toBeDefined();
      const fix = deadlockDiag!.suggestedFix!;

      // Apply exact 1-click fix suggested by Deadlock Inspector
      const fixedGraph =
        fix.action === 'INSERT_PRIORITY_MERGER'
          ? applyInsertPriorityMerger(demo, fix.targetEdgeId, fix.targetNodeId)
          : applyInsertOverflowSink(demo, fix.targetEdgeId, fix.itemId, fix.targetNodeId);

      const after = await solveFactoryGraph(fixedGraph, profile);
      const remainingDeadlocks = Object.values(after.diagnosticsByEdge)
        .flat()
        .filter((d) => d.code === 'CYCLIC_DEADLOCK');

      expect(remainingDeadlocks.length, `Deadlock should be resolved for ${id}`).toBe(0);
      expect(Object.values(after.edges).some((e) => e.flowPerMin > 0)).toBe(true);
    }
  });

  it('Wizard tier integrity: Alternates never unlock before Standard recipes, locked targets error clearly, and Standard Guild Trussing expands cleanly', async () => {
    for (const id of ['vanilla', 'sf_plus', 'pep', 'fantisfactory'] as ModProfileId[]) {
      const profile = loadProfile(id);
      for (const item of Object.values(profile.items)) {
        if (item.isRawResource) continue;
        const recs = Object.values(profile.recipes).filter((r) => {
          const m = profile.machines[r.machineId];
          return m && m.category !== 'power' && r.outputs[0]?.itemId === item.id;
        });
        const stds = recs.filter((r) => !r.isAlternate);
        const alts = recs.filter((r) => r.isAlternate);
        if (stds.length > 0 && alts.length > 0) {
          const minStd = Math.min(...stds.map((r) => r.tier));
          const minAlt = Math.min(...alts.map((r) => r.tier));
          expect(minAlt, `${id}: ${item.name} alt tier ${minAlt} < std tier ${minStd}`).toBeGreaterThanOrEqual(minStd);
        }
      }
    }

    const ff = loadProfile('fantisfactory');
    const guildTrussing = findItem(ff, 'Heavy Modular Frame');
    expect(guildTrussing.name).toBe('Guild Trussing');

    // Tier 3 cannot craft Tier 6 Guild Trussing -> throws clear actionable error instead of 0-stage raw fallback!
    await expect(
      planProductionChain(ff, {
        targetItemId: guildTrussing.id,
        targetRatePerMin: 30,
        maxTier: 3,
        allowAlternates: false,
      })
    ).rejects.toThrow(/Tier 6/i);

    // Tier 6 with Allow Alternates OFF -> cleanly expands full Standard Guild Trussing chain!
    const plan = await planProductionChain(ff, {
      targetItemId: guildTrussing.id,
      targetRatePerMin: 30,
      maxTier: 6,
      allowAlternates: false,
    });
    expect(plan.summary.selectedRecipes.length).toBeGreaterThanOrEqual(5);
    expect(plan.summary.selectedRecipes.every((sr) => !ff.recipes[sr.recipeId].isAlternate)).toBe(true);

    const solved = await solveFactoryGraph(plan.graph, ff);
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(solved.nodes[targetSink!.id].inputRates[guildTrussing.id]).toBeCloseTo(30, 2);
  });
});

describe('Auto-Expand Maximize from Dedicated Resources & Supply Downstream Recalculation', () => {
  it('Vanilla: maximizes Reinforced Iron Plate downstream from dedicated Iron Ore (120/min -> 10/min)', async () => {
    const vanilla = loadProfile('vanilla');
    const rip = findItem(vanilla, 'Reinforced Iron Plate');
    const ironOre = findItem(vanilla, 'Iron Ore');

    const relevantStd = getRelevantRawResources(vanilla, rip.id, 4, false);
    expect(relevantStd.some((r) => r.itemId === ironOre.id && r.fromStandardPath)).toBe(true);

    const plan = await planProductionChain(vanilla, {
      targetItemId: rip.id,
      targetRatePerMin: 30,
      maxTier: 4,
      allowAlternates: false,
      mode: 'maximize_output',
      resourceBudgets: { [ironOre.id]: 120 },
    });

    expect(plan.summary.mode).toBe('maximize_output');
    expect(plan.summary.targetRatePerMin).toBeCloseTo(10, 3);
    expect(plan.summary.limitingResourceIds).toContain(ironOre.id);
    const ironSrc = plan.graph.nodes.find(
      (n): n is SourceNode => n.kind === 'source' && n.itemId === ironOre.id
    );
    expect(ironSrc).toBeDefined();
    expect(ironSrc!.locked).toBe(true);
    expect(ironSrc!.ratePerMin).toBeCloseTo(120, 3);

    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(solved.nodes[targetSink!.id].inputRates[rip.id]).toBeCloseTo(10, 3);
  });

  it('Vanilla: multi-resource budget with alternates optimizes recipe mix (120 Iron + 120 Copper -> 24 RIP/min)', async () => {
    const vanilla = loadProfile('vanilla');
    const rip = findItem(vanilla, 'Reinforced Iron Plate');
    const ironOre = findItem(vanilla, 'Iron Ore');
    const copperOre = findItem(vanilla, 'Copper Ore');

    const plan = await planProductionChain(vanilla, {
      targetItemId: rip.id,
      targetRatePerMin: 1,
      maxTier: 4,
      allowAlternates: true,
      mode: 'maximize_output',
      resourceBudgets: {
        [ironOre.id]: 120,
        [copperOre.id]: 120,
      },
    });

    // With Stitched Iron Plate, 120 Iron Ore + 80 Copper Ore yields 24 RIP/min (vs 10/min standard!)
    expect(plan.summary.targetRatePerMin).toBeGreaterThan(20);
    expect(plan.summary.limitingResourceIds).toContain(ironOre.id);
    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(solved.nodes[targetSink!.id].inputRates[rip.id]).toBeCloseTo(
      plan.summary.targetRatePerMin,
      2
    );
  });

  it('Vanilla: dedicating a craftable intermediate (180 Iron Ingot/min -> 120 Iron Plate/min) skips upstream smelting', async () => {
    const vanilla = loadProfile('vanilla');
    const ironPlate = findItem(vanilla, 'Iron Plate');
    const ironIngot = findItem(vanilla, 'Iron Ingot');

    const plan = await planProductionChain(vanilla, {
      targetItemId: ironPlate.id,
      targetRatePerMin: 1,
      maxTier: 4,
      allowAlternates: false,
      mode: 'maximize_output',
      resourceBudgets: { [ironIngot.id]: 180 },
    });

    expect(plan.summary.targetRatePerMin).toBeCloseTo(120, 3);
    expect(plan.summary.selectedRecipes).toHaveLength(1);
    expect(plan.summary.selectedRecipes[0].machineCount).toBeCloseTo(6, 3);
    const ingotSrc = plan.graph.nodes.find(
      (n): n is SourceNode => n.kind === 'source' && n.itemId === ironIngot.id
    );
    expect(ingotSrc?.locked).toBe(true);
    expect(ingotSrc?.ratePerMin).toBeCloseTo(180, 3);

    const solved = await solveFactoryGraph(plan.graph, vanilla);
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(solved.nodes[targetSink!.id].inputRates[ironPlate.id]).toBeCloseTo(120, 3);
  });

  it('Vanilla: rejects unrelated or self-referential dedicated resources with clear actionable errors', async () => {
    const vanilla = loadProfile('vanilla');
    const ironPlate = findItem(vanilla, 'Iron Plate');
    const sulfur = findItem(vanilla, 'Sulfur');

    await expect(
      planProductionChain(vanilla, {
        targetItemId: ironPlate.id,
        targetRatePerMin: 1,
        maxTier: 4,
        allowAlternates: false,
        mode: 'maximize_output',
        resourceBudgets: { [sulfur.id]: 120 },
      })
    ).rejects.toThrow(/Iron Ore/i);

    await expect(
      planProductionChain(vanilla, {
        targetItemId: ironPlate.id,
        targetRatePerMin: 1,
        maxTier: 4,
        allowAlternates: false,
        mode: 'maximize_output',
        resourceBudgets: { [ironPlate.id]: 120 },
      })
    ).rejects.toThrow(/target output item/i);
  });

  it('FantisFactory: maximizes Riveted Iron Plate downstream from dedicated raw iron ore', async () => {
    const ff = loadProfile('fantisfactory');
    const rip = findItem(ff, 'Reinforced Iron Plate');
    const rawRaws = getRelevantRawResources(ff, rip.id, 4, false);
    expect(rawRaws.length).toBeGreaterThan(0);

    const plan = await planProductionChain(ff, {
      targetItemId: rip.id,
      targetRatePerMin: 1,
      maxTier: 4,
      allowAlternates: false,
      mode: 'maximize_output',
      resourceBudgets: { [rawRaws[0].itemId]: 240 },
    });

    expect(plan.summary.targetRatePerMin).toBeGreaterThan(0);
    expect(plan.summary.limitingResourceIds).toContain(rawRaws[0].itemId);
    const solved = await solveFactoryGraph(plan.graph, ff);
    expect(solved.status).toBe('optimal');
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
    expect(solved.nodes[targetSink!.id].inputRates[rip.id]).toBeCloseTo(
      plan.summary.targetRatePerMin,
      2
    );
  });

  it('Supply Node Recalculate Downstream scales entire chain live when supply changes and bakes cleanly', async () => {
    const vanilla = loadProfile('vanilla');
    const rip = findItem(vanilla, 'Reinforced Iron Plate');
    const ironOre = findItem(vanilla, 'Iron Ore');

    const plan = await planProductionChain(vanilla, {
      targetItemId: rip.id,
      targetRatePerMin: 10,
      maxTier: 4,
      allowAlternates: false,
    });
    const ironSrc = plan.graph.nodes.find(
      (n): n is SourceNode => n.kind === 'source' && n.itemId === ironOre.id
    )!;
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;

    useFactoryStore.setState({
      profile: vanilla,
      graph: plan.graph,
      activeSubGraphPath: [],
      plannerConstraints: { noUnderclocking: false, noOverclocking: false, noSomersloops: false },
    });

    // User edits Supply Node from 120 -> 480 and clicks Recalculate Downstream
    useFactoryStore.getState().updateNode(ironSrc.id, {
      ratePerMin: 480,
      autoSupply: false,
      locked: true,
    });
    useFactoryStore.getState().autoScaleDownstreamOfNode(ironSrc.id);

    const solved480 = await solveFactoryGraph(useFactoryStore.getState().graph, vanilla);
    expect(solved480.status).toBe('optimal');
    expect(solved480.nodes[targetSink.id].inputRates[rip.id]).toBeCloseTo(40, 2);

    // User edits Supply Node again from 480 -> 240 -> live downstream recalculates to 20/min!
    useFactoryStore.getState().updateNode(ironSrc.id, {
      ratePerMin: 240,
      autoSupply: false,
      locked: true,
    });
    const solved240 = await solveFactoryGraph(useFactoryStore.getState().graph, vanilla);
    expect(solved240.status).toBe('optimal');
    expect(solved240.nodes[targetSink.id].inputRates[rip.id]).toBeCloseTo(20, 2);

    // Bake locks solved counts back into fixed machineCounts
    useFactoryStore.setState({ solverResult: solved240 });
    useFactoryStore.getState().lockDownstreamAutoScaleOfNode(ironSrc.id);

    const bakedMachines = useFactoryStore
      .getState()
      .graph.nodes.filter((n): n is MachineNode => n.kind === 'machine');
    expect(bakedMachines.every((m) => !m.autoScale)).toBe(true);
    const solvedBaked = await solveFactoryGraph(useFactoryStore.getState().graph, vanilla);
    expect(solvedBaked.nodes[targetSink.id].inputRates[rip.id]).toBeCloseTo(20, 2);
  });

  it('Supply Node Recalculate Downstream recalculates ALL downstream machines and other resources (even previously locked ones) to match', async () => {
    const vanilla = loadProfile('vanilla');
    const eib = findItem(vanilla, 'Encased Industrial Beam');
    const ironOre = findItem(vanilla, 'Iron Ore');
    const coal = findItem(vanilla, 'Coal');
    const limestone = findItem(vanilla, 'Limestone');

    // Start from a From-Resources plan where Iron Ore, Coal, and Limestone were all locked
    const plan = await planProductionChain(vanilla, {
      targetItemId: eib.id,
      targetRatePerMin: 1,
      maxTier: 4,
      allowAlternates: false,
      mode: 'maximize_output',
      resourceBudgets: {
        [ironOre.id]: 120,
        [coal.id]: 120,
        [limestone.id]: 120,
      },
    });
    const ironSrc = plan.graph.nodes.find(
      (n): n is SourceNode => n.kind === 'source' && n.itemId === ironOre.id
    )!;
    const coalSrc = plan.graph.nodes.find(
      (n): n is SourceNode => n.kind === 'source' && n.itemId === coal.id
    )!;
    const limeSrc = plan.graph.nodes.find(
      (n): n is SourceNode => n.kind === 'source' && n.itemId === limestone.id
    )!;
    const targetSink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;

    // Verify all 3 resources started locked
    expect(ironSrc.locked).toBe(true);
    expect(coalSrc.locked).toBe(true);
    expect(limeSrc.locked).toBe(true);

    useFactoryStore.setState({
      profile: vanilla,
      graph: plan.graph,
      activeSubGraphPath: [],
      plannerConstraints: { noUnderclocking: false, noOverclocking: false, noSomersloops: false },
    });

    // User sets Iron Ore to 240 and clicks Recalculate Downstream ->
    // Coal (240), Limestone (225), Concrete Constructor, Foundry, Steel Beam, and EIB ALL recalculate to match!
    useFactoryStore.getState().updateNode(ironSrc.id, {
      ratePerMin: 240,
      autoSupply: false,
      locked: true,
    });
    useFactoryStore.getState().autoScaleDownstreamOfNode(ironSrc.id);

    const solved240 = await solveFactoryGraph(useFactoryStore.getState().graph, vanilla);
    expect(solved240.status).toBe('optimal');
    // Satisfactory 1.2: 240 Iron Ore + 240 Coal -> 240 Steel Ingot -> 60 Steel Beam
    // -> 20 Encased Industrial Beam/min (3 Steel Beam + 6 Concrete each = 120 Concrete = 360 Limestone!)
    expect(solved240.nodes[coalSrc.id].outputRates[coal.id]).toBeCloseTo(240, 2);
    expect(solved240.nodes[limeSrc.id].outputRates[limestone.id]).toBeCloseTo(360, 2);
    expect(solved240.nodes[targetSink.id].inputRates[eib.id]).toBeCloseTo(20, 2);

    // Clicking Bake writes the recalculated Coal (240) and Limestone (360) rates back into the SourceNodes!
    useFactoryStore.setState({ solverResult: solved240 });
    useFactoryStore.getState().lockDownstreamAutoScaleOfNode(ironSrc.id);
    const updatedCoal = useFactoryStore.getState().graph.nodes.find((n) => n.id === coalSrc.id) as SourceNode;
    const updatedLime = useFactoryStore.getState().graph.nodes.find((n) => n.id === limeSrc.id) as SourceNode;
    expect(updatedCoal.ratePerMin).toBeCloseTo(240, 2);
    expect(updatedLime.ratePerMin).toBeCloseTo(360, 2);
  });
});

describe('Auto-Expand Multi-Item Planning, Resource Limits, and Banned Resources', () => {
  it('plans multiple items together including an intermediate target (RIP + Rotor + Modular Frame) and solves cleanly', async () => {
    const vanilla = loadProfile('vanilla');
    const rip = findItem(vanilla, 'Reinforced Iron Plate');
    const rotor = findItem(vanilla, 'Rotor');
    const frame = findItem(vanilla, 'Modular Frame');

    const plan = await planProductionChain(vanilla, {
      targetItemId: rip.id,
      targetRatePerMin: 10,
      targetOutputs: [
        { itemId: rip.id, ratePerMin: 10 },
        { itemId: rotor.id, ratePerMin: 10 },
        { itemId: frame.id, ratePerMin: 5 },
      ],
      maxTier: 4,
      allowAlternates: false,
    });

    expect(plan.summary.targetOutputs).toHaveLength(3);
    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');

    // All 3 Target Sinks must receive their exact requested rates (Modular Frame must NOT starve RIP!)
    for (const [itemId, expected] of [
      [rip.id, 10],
      [rotor.id, 10],
      [frame.id, 5],
    ] as const) {
      const sink = plan.graph.nodes.find(
        (n) => n.kind === 'sink' && !n.isOverflowSink && n.itemId === itemId
      );
      expect(sink).toBeDefined();
      expect(solved.nodes[sink!.id].inputRates[itemId]).toBeCloseTo(expected, 2);
    }
  });

  it('maximizes multiple items in exact ratio under strict resource limits (Iron Ore 240/min)', async () => {
    const vanilla = loadProfile('vanilla');
    const plate = findItem(vanilla, 'Iron Plate');
    const rod = findItem(vanilla, 'Iron Rod');
    const ironOre = findItem(vanilla, 'Iron Ore');

    // Iron Plate takes 1.5 Iron Ore each; Iron Rod takes 1.0 Iron Ore each.
    // Ratio 1 Plate : 2 Rods -> per unit scale: 1*1.5 + 2*1.0 = 3.5 Iron Ore.
    // At 240 Iron Ore/min: scale = 240 / 3.5 = 68.5714 -> 68.5714 Plate + 137.1429 Rod!
    const plan = await planProductionChain(vanilla, {
      targetItemId: plate.id,
      targetRatePerMin: 1,
      targetOutputs: [
        { itemId: plate.id, ratePerMin: 1 },
        { itemId: rod.id, ratePerMin: 2 },
      ],
      maxTier: 4,
      allowAlternates: false,
      mode: 'maximize_output',
      resourceBudgets: { [ironOre.id]: 240 },
      strictResourceBudget: true,
    });

    expect(plan.summary.limitingResourceIds).toContain(ironOre.id);
    expect(plan.summary.rawInputs).toHaveLength(1);
    expect(plan.summary.rawInputs[0].itemId).toBe(ironOre.id);
    expect(plan.summary.rawInputs[0].ratePerMin).toBeCloseTo(240, 2);

    const outPlate = plan.summary.targetOutputs.find((o) => o.itemId === plate.id)!;
    const outRod = plan.summary.targetOutputs.find((o) => o.itemId === rod.id)!;
    expect(outPlate.ratePerMin).toBeCloseTo(240 / 3.5, 2);
    expect(outRod.ratePerMin).toBeCloseTo((240 / 3.5) * 2, 2);

    const solved = await solveFactoryGraph(plan.graph, vanilla);
    expect(solved.status).toBe('optimal');
  });

  it('Target Output mode enforces resource limits and reports exact max achievable % when exceeded', async () => {
    const vanilla = loadProfile('vanilla');
    const plate = findItem(vanilla, 'Iron Plate');
    const ironOre = findItem(vanilla, 'Iron Ore');

    // 100 Iron Plate/min requires 150 Iron Ore/min, but cap is 75 Iron Ore/min (50%)
    await expect(
      planProductionChain(vanilla, {
        targetItemId: plate.id,
        targetRatePerMin: 100,
        maxTier: 4,
        allowAlternates: false,
        mode: 'target_output',
        resourceBudgets: { [ironOre.id]: 75 },
      })
    ).rejects.toThrow(/50%/i);
  });

  it('plans around Banned Resources using alternate recipes (Computer without Crude Oil; RIP without Screws)', async () => {
    const vanilla = loadProfile('vanilla');
    const computer = findItem(vanilla, 'Computer');
    const crudeOil = findItem(vanilla, 'Crude Oil');

    // Standard Computer needs Plastic (Crude Oil), so banning Crude Oil with alternates OFF must fail cleanly
    await expect(
      planProductionChain(vanilla, {
        targetItemId: computer.id,
        targetRatePerMin: 5,
        maxTier: 8,
        allowAlternates: false,
        bannedResourceIds: [crudeOil.id],
      })
    ).rejects.toThrow(/without Crude Oil/i);

    // With alternates ON, HiGHS routes around Crude Oil completely via Crystal Computer + Silicon Circuit Board!
    const noOilPlan = await planProductionChain(vanilla, {
      targetItemId: computer.id,
      targetRatePerMin: 5,
      maxTier: 8,
      allowAlternates: true,
      bannedResourceIds: [crudeOil.id],
    });
    expect(noOilPlan.summary.bannedResourceIds).toContain(crudeOil.id);
    expect(noOilPlan.summary.rawInputs.some((r) => r.itemId === crudeOil.id)).toBe(false);
    const noOilSolved = await solveFactoryGraph(noOilPlan.graph, vanilla);
    expect(noOilSolved.status).toBe('optimal');
    const compSink = noOilPlan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;
    expect(noOilSolved.nodes[compSink.id].inputRates[computer.id]).toBeCloseTo(5, 2);

    // Banning Screws on Reinforced Iron Plate routes via Stitched Iron Plate with zero Screw machines!
    const rip = findItem(vanilla, 'Reinforced Iron Plate');
    const screw = findItem(vanilla, 'Screws');
    const noScrewPlan = await planProductionChain(vanilla, {
      targetItemId: rip.id,
      targetRatePerMin: 10,
      maxTier: 6,
      allowAlternates: true,
      bannedResourceIds: [screw.id],
    });
    const usesScrew = noScrewPlan.summary.selectedRecipes.some((sr) => {
      const rec = vanilla.recipes[sr.recipeId];
      return rec.inputs.some((i) => i.itemId === screw.id) || rec.outputs.some((o) => o.itemId === screw.id);
    });
    expect(usesScrew).toBe(false);
    const noScrewSolved = await solveFactoryGraph(noScrewPlan.graph, vanilla);
    expect(noScrewSolved.status).toBe('optimal');
  });

  it('plans around banned Raw Quartz / Bauxite when alternates exist, and reports cleanly when impossible', async () => {
    const vanilla = loadProfile('vanilla');
    const alclad = findItem(vanilla, 'Alclad Aluminum Sheet');
    const bauxite = findItem(vanilla, 'Bauxite');
    const rawQuartz = findItem(vanilla, 'Raw Quartz');

    // Alclad Aluminum Sheet can be made WITHOUT Raw Quartz (via Sloppy Alumina + Pure Aluminum Ingot!)
    const noQuartzPlan = await planProductionChain(vanilla, {
      targetItemId: alclad.id,
      targetRatePerMin: 30,
      maxTier: 8,
      allowAlternates: true,
      bannedResourceIds: [rawQuartz.id],
    });
    expect(noQuartzPlan.summary.rawInputs.some((r) => r.itemId === rawQuartz.id)).toBe(false);
    const solved = await solveFactoryGraph(noQuartzPlan.graph, vanilla);
    expect(solved.status).toBe('optimal');

    // At Tier 7-8 (no Converter), Alclad Aluminum Sheet cannot be made without Bauxite -> clear error!
    await expect(
      planProductionChain(vanilla, {
        targetItemId: alclad.id,
        targetRatePerMin: 30,
        maxTier: 8,
        allowAlternates: true,
        bannedResourceIds: [bauxite.id],
      })
    ).rejects.toThrow(/without Bauxite/i);
  });
});
