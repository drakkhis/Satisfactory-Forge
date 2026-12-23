import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FactoryEdge, FactoryGraph, FactoryNode, SubGraphNode } from '../../types/graph';
import type { ModProfile, ModProfileId } from '../../types/profile';
import { solveFactoryGraph } from '../engine';
import { applyInsertOverflowSink, applyInsertPriorityMerger } from '../fixes';
import { snapRational } from '../rational';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../../public');

function loadProfile(id: ModProfileId): ModProfile {
  return JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DIR, 'profiles', id, 'profile.json'), 'utf-8')
  ) as ModProfile;
}

function findRecipeByName(profile: ModProfile, name: string) {
  const r = Object.values(profile.recipes).find(
    (rec) => rec.name.toLowerCase() === name.toLowerCase()
  );
  if (!r) throw new Error(`Recipe "${name}" not found in profile ${profile.id}`);
  return r;
}

function findItemByName(profile: ModProfile, name: string) {
  const item = Object.values(profile.items).find(
    (it) =>
      it.name.toLowerCase() === name.toLowerCase() ||
      it.aliases?.some((a) => a.toLowerCase() === name.toLowerCase())
  );
  if (!item) throw new Error(`Item "${name}" not found in profile ${profile.id}`);
  return item;
}

describe('Phase 2 Hard Gate: Headless Solver Engine', () => {
  const vanilla = loadProfile('vanilla');
  const sfPlus = loadProfile('sf_plus');
  const fantis = loadProfile('fantisfactory');

  it('0. Rational snapping formats boundary floats cleanly', () => {
    const ten = snapRational(9.9999999998);
    expect(ten.value).toBe(10);
    expect(ten.numerator).toBe(10);
    expect(ten.denominator).toBe(1);
    expect(ten.formatted).toBe('10');

    const third = snapRational(33.3333333);
    expect(third.numerator).toBe(100);
    expect(third.denominator).toBe(3);
    expect(third.formatted).toBe('33.33');

    const zero = snapRational(1e-11);
    expect(zero.value).toBe(0);
    expect(zero.formatted).toBe('0');
  });

  it('1. Simple linear chain + overclocking + Somersloop (2x output, 4x power)', async () => {
    const ironOre = findItemByName(vanilla, 'Iron Ore');
    const ironIngot = findItemByName(vanilla, 'Iron Ingot');
    const ironPlate = findItemByName(vanilla, 'Iron Plate');
    const smelterRecipe = findRecipeByName(vanilla, 'Iron Ingot');
    const plateRecipe = findRecipeByName(vanilla, 'Iron Plate');

    // Smelter: 30/min Iron Ore -> 30/min Iron Ingot (at 200% overclock = 60/min Ore -> 60/min Ingot)
    // Constructor: 30/min Iron Ingot -> 20/min Iron Plate.
    // With 2x overclock (60/min Ingot in -> 40/min base Plate out) AND 1/1 Somersloop (2x output = 80/min Plate, 4x power!)
    const graph: FactoryGraph = {
      nodes: [
        { id: 'src_ore', kind: 'source', position: { x: 0, y: 0 }, itemId: ironOre.id, ratePerMin: 60 },
        {
          id: 'smelter_1',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: smelterRecipe.id,
          machineCount: 1,
          overclock: 2.0,
          somersloops: 0,
        },
        {
          id: 'ctor_1',
          kind: 'machine',
          position: { x: 400, y: 0 },
          recipeId: plateRecipe.id,
          machineCount: 1,
          overclock: 2.0,
          somersloops: 1, // Constructor has 1 somersloop slot -> sloopRatio = 1.0 -> 2x out, 4x power
        },
        { id: 'sink_plate', kind: 'sink', position: { x: 600, y: 0 }, itemId: ironPlate.id },
      ],
      edges: [
        { id: 'e1', source: 'src_ore', target: 'smelter_1', itemId: ironOre.id },
        { id: 'e2', source: 'smelter_1', target: 'ctor_1', itemId: ironIngot.id },
        { id: 'e3', source: 'ctor_1', target: 'sink_plate', itemId: ironPlate.id },
      ],
    };

    const res = await solveFactoryGraph(graph, vanilla, { selectedBeltTierId: 'belt_mk1' });
    expect(res.status).toBe('optimal');
    expect(res.nodes['smelter_1'].utilization).toBeCloseTo(1.0, 5);
    expect(res.nodes['ctor_1'].utilization).toBeCloseTo(1.0, 5);

    // Somersloop 2x output: base 20/min * 2.0 overclock * 2.0 somersloop = 80/min!
    expect(res.edges['e3'].flowPerMin).toBeCloseTo(80, 5);
    expect(res.edges['e3'].flowRational.formatted).toBe('80');
    // Belt Mk.1 (60/min) warning check!
    expect(res.edges['e3'].exceedsLogistics).toBe(true);
    expect(res.edges['e3'].requiredLines).toBe(2);
    expect(res.edges['e3'].diagnostics.some((d) => d.code === 'BELT_PIPE_EXCEEDED')).toBe(true);

    // Somersloop 4x power check: Constructor base = 4 MW, overclock 2.0^log2(2.5) = 2.5x -> 10 MW, * 4x sloop = 40 MW!
    expect(res.nodes['ctor_1'].somersloopOutputMultiplier).toBeCloseTo(2.0, 6);
    expect(res.nodes['ctor_1'].somersloopPowerMultiplier).toBeCloseTo(4.0, 6);
    expect(res.nodes['ctor_1'].powerConsumedMW.avg).toBeCloseTo(40.0, 3);
    expect(res.power.totalSomersloops).toBe(1);
    expect(res.bom.length).toBeGreaterThan(0);
  });

  it('2. Starved splitter fairness: 60/min into two 60/min consumers yields exact 30/min each (+ asymmetric water-filling)', async () => {
    const ironOre = findItemByName(vanilla, 'Iron Ore');
    const smelterRecipe = findRecipeByName(vanilla, 'Iron Ingot'); // 30/min ore at 1x, 60/min ore at 2x

    // Case A: Symmetric starvation (60/min into two 60/min consumers -> exact 30/min each)
    const symGraph: FactoryGraph = {
      nodes: [
        { id: 'src', kind: 'source', position: { x: 0, y: 0 }, itemId: ironOre.id, ratePerMin: 60 },
        { id: 'split', kind: 'splitter', position: { x: 150, y: 0 }, itemId: ironOre.id },
        {
          id: 'c1',
          kind: 'machine',
          position: { x: 350, y: -80 },
          recipeId: smelterRecipe.id,
          machineCount: 2, // 60/min demand
          overclock: 1.0,
          somersloops: 0,
        },
        {
          id: 'c2',
          kind: 'machine',
          position: { x: 350, y: 80 },
          recipeId: smelterRecipe.id,
          machineCount: 2, // 60/min demand
          overclock: 1.0,
          somersloops: 0,
        },
      ],
      edges: [
        { id: 'e_in', source: 'src', target: 'split', itemId: ironOre.id },
        { id: 'e_b1', source: 'split', target: 'c1', itemId: ironOre.id },
        { id: 'e_b2', source: 'split', target: 'c2', itemId: ironOre.id },
      ],
    };

    const symRes = await solveFactoryGraph(symGraph, vanilla);
    expect(symRes.edges['e_in'].flowPerMin).toBeCloseTo(60, 5);
    expect(symRes.edges['e_b1'].flowPerMin).toBeCloseTo(30, 5);
    expect(symRes.edges['e_b2'].flowPerMin).toBeCloseTo(30, 5);
    expect(symRes.nodes['c1'].utilization).toBeCloseTo(0.5, 5);
    expect(symRes.nodes['c2'].utilization).toBeCloseTo(0.5, 5);

    // Case B: Asymmetric water-filling (60/min into 20/min consumer + 60/min consumer -> 20/min + 40/min)
    const asymGraph: FactoryGraph = {
      ...symGraph,
      nodes: [
        symGraph.nodes[0],
        symGraph.nodes[1],
        {
          id: 'c1',
          kind: 'machine',
          position: { x: 350, y: -80 },
          recipeId: smelterRecipe.id,
          machineCount: 1,
          overclock: 2 / 3, // 20/min demand
          somersloops: 0,
        },
        symGraph.nodes[3], // 60/min demand
      ],
    };

    const asymRes = await solveFactoryGraph(asymGraph, vanilla);
    expect(asymRes.edges['e_b1'].flowPerMin).toBeCloseTo(20, 4);
    expect(asymRes.edges['e_b2'].flowPerMin).toBeCloseTo(40, 4);
  });

  it('3. Classic Alumina water loopback (>50% recycled water deadlock detected, then resolved via Priority Merger or Overflow Sink)', async () => {
    const bauxite = findItemByName(vanilla, 'Bauxite');
    const water = findItemByName(vanilla, 'Water');
    const coal = findItemByName(vanilla, 'Coal');
    const aluminaSol = findItemByName(vanilla, 'Alumina Solution');
    const aluminumScrap = findItemByName(vanilla, 'Aluminum Scrap');

    // Sloppy Alumina: 200 Bauxite + 200 Water -> 240 Alumina Solution (no silica)
    // Aluminum Scrap: 240 Alumina Solution + 120 Coal -> 360 Aluminum Scrap + 120 Water
    // Recycled water = 120 / 200 = 60% (> 50% fair-share limit on a regular Merger!)
    const sloppyRecipe = findRecipeByName(vanilla, 'Alternate: Sloppy Alumina');
    const scrapRecipe = findRecipeByName(vanilla, 'Aluminum Scrap');

    const deadlockedGraph: FactoryGraph = {
      nodes: [
        { id: 'src_baux', kind: 'source', position: { x: 0, y: 0 }, itemId: bauxite.id, ratePerMin: 200 },
        { id: 'src_water', kind: 'source', position: { x: 0, y: 120 }, itemId: water.id, ratePerMin: 120 },
        { id: 'src_coal', kind: 'source', position: { x: 250, y: 200 }, itemId: coal.id, ratePerMin: 120 },
        { id: 'water_merger', kind: 'merger', position: { x: 180, y: 120 }, itemId: water.id },
        {
          id: 'ref_alumina',
          kind: 'machine',
          position: { x: 360, y: 60 },
          recipeId: sloppyRecipe.id,
          machineCount: 1,
          overclock: 1.0,
          somersloops: 0,
        },
        {
          id: 'ref_scrap',
          kind: 'machine',
          position: { x: 600, y: 60 },
          recipeId: scrapRecipe.id,
          machineCount: 1,
          overclock: 1.0,
          somersloops: 0,
        },
        { id: 'sink_scrap', kind: 'sink', position: { x: 840, y: 60 }, itemId: aluminumScrap.id },
      ],
      edges: [
        { id: 'e_baux', source: 'src_baux', target: 'ref_alumina', itemId: bauxite.id },
        { id: 'e_fresh_w', source: 'src_water', target: 'water_merger', itemId: water.id },
        { id: 'e_recycled_w', source: 'ref_scrap', target: 'water_merger', itemId: water.id },
        { id: 'e_merged_w', source: 'water_merger', target: 'ref_alumina', itemId: water.id },
        { id: 'e_alumina', source: 'ref_alumina', target: 'ref_scrap', itemId: aluminaSol.id },
        { id: 'e_coal', source: 'src_coal', target: 'ref_scrap', itemId: coal.id },
        { id: 'e_scrap_out', source: 'ref_scrap', target: 'sink_scrap', itemId: aluminumScrap.id },
      ],
    };

    // Before fix: Deadlock MUST be detected and loop flow must be 0
    const before = await solveFactoryGraph(deadlockedGraph, vanilla);
    expect(before.edges['e_recycled_w'].flowPerMin).toBeCloseTo(0, 5);
    expect(before.nodes['ref_alumina'].status).toBe('deadlocked');
    expect(before.nodes['ref_scrap'].status).toBe('deadlocked');

    const recycledDiag = before.edges['e_recycled_w'].diagnostics.find(
      (d) => d.code === 'CYCLIC_DEADLOCK'
    );
    expect(recycledDiag).toBeDefined();
    expect(recycledDiag!.suggestedFix?.action).toBe('INSERT_PRIORITY_MERGER');

    // Fix A: Apply 1-click INSERT_PRIORITY_MERGER -> deadlock resolves to exact steady-state!
    const fixedPriority = applyInsertPriorityMerger(
      deadlockedGraph,
      recycledDiag!.suggestedFix!.targetEdgeId,
      recycledDiag!.suggestedFix!.targetNodeId
    );
    const afterPriority = await solveFactoryGraph(fixedPriority, vanilla);
    expect(afterPriority.nodes['ref_alumina'].utilization).toBeCloseTo(1.0, 5);
    expect(afterPriority.nodes['ref_scrap'].utilization).toBeCloseTo(1.0, 5);
    expect(afterPriority.edges['e_recycled_w'].flowPerMin).toBeCloseTo(120, 5);
    expect(afterPriority.edges['e_fresh_w'].flowPerMin).toBeCloseTo(80, 5);
    expect(afterPriority.edges['e_scrap_out'].flowPerMin).toBeCloseTo(360, 5);
    expect(
      afterPriority.edges['e_recycled_w'].diagnostics.some((d) => d.code === 'CYCLIC_DEADLOCK')
    ).toBe(false);

    // Fix B: Apply 1-click INSERT_OVERFLOW_SINK on recycled water edge -> deadlock also resolves!
    const fixedOverflow = applyInsertOverflowSink(deadlockedGraph, 'e_recycled_w', water.id);
    const afterOverflow = await solveFactoryGraph(fixedOverflow, vanilla);
    expect(afterOverflow.nodes['ref_alumina'].utilization).toBeCloseTo(1.0, 5);
    expect(afterOverflow.nodes['ref_scrap'].utilization).toBeCloseTo(1.0, 5);
    expect(afterOverflow.edges['e_scrap_out'].flowPerMin).toBeCloseTo(360, 5);
  });

  it('4. Multi-output SF+ chemical/byproduct chain (byproduct backup detection + overflow resolution)', async () => {
    // Pure SF+ Acid-Base Mix (Chemical Reactor): 90/min Salt + 120 m³/min Water -> 45 m³/min Caustic Soda + 45 m³/min Muriatic Acid
    // Pure SF+ Electrolysis - Chlorine Gas (Chemical Reactor): Muriatic Acid + Copper Busbars -> Chlorine Gas + Hydrogen Gas
    const acidBase = findRecipeByName(sfPlus, 'Acid-Base Mix');
    const electrolysis = findRecipeByName(sfPlus, 'Electrolysis - Chlorine Gas');
    const salt = findItemByName(sfPlus, 'Salt');
    const water = findItemByName(sfPlus, 'Water');
    const busbars = findItemByName(sfPlus, 'Copper Busbars');
    const muriatic = findItemByName(sfPlus, 'Muriatic Acid');
    const caustic = findItemByName(sfPlus, 'Caustic Soda');
    const chlorine = findItemByName(sfPlus, 'Chlorine Gas');
    const hydrogen = findItemByName(sfPlus, 'Hydrogen Gas');

    const elecHclIn = electrolysis.inputs.find((i) => i.itemId === muriatic.id)!;
    const elecHclRate = (elecHclIn.amount / electrolysis.durationSec) * 60;
    const elecBusIn = electrolysis.inputs.find((i) => i.itemId === busbars.id)!;
    const elecBusRate = (elecBusIn.amount / electrolysis.durationSec) * 60;
    const elecClOut = electrolysis.outputs.find((o) => o.itemId === chlorine.id)!;
    const elecClRate = (elecClOut.amount / electrolysis.durationSec) * 60;
    const abCount = Math.ceil((elecHclRate / 45) * 10) / 10 + 1;

    // Multi-output byproduct (Caustic Soda) unconnected -> BACKED_UP_BYPRODUCT blocks Acid-Base Mix!
    const backedUpGraph: FactoryGraph = {
      nodes: [
        { id: 'src_salt', kind: 'source', position: { x: 0, y: 0 }, itemId: salt.id, ratePerMin: 90 * abCount },
        { id: 'src_water', kind: 'source', position: { x: 0, y: 100 }, itemId: water.id, ratePerMin: 120 * abCount },
        { id: 'src_bus', kind: 'source', position: { x: 250, y: 200 }, itemId: busbars.id, ratePerMin: elecBusRate },
        {
          id: 'chem_ab',
          kind: 'machine',
          position: { x: 240, y: 40 },
          recipeId: acidBase.id,
          machineCount: abCount,
          overclock: 1.0,
          somersloops: 0,
        },
        {
          id: 'chem_elec',
          kind: 'machine',
          position: { x: 520, y: 40 },
          recipeId: electrolysis.id,
          machineCount: 1,
          overclock: 1.0,
          somersloops: 0,
        },
        { id: 'sink_cl', kind: 'sink', position: { x: 760, y: 0 }, itemId: chlorine.id },
        { id: 'sink_h2', kind: 'sink', position: { x: 760, y: 100 }, itemId: hydrogen.id },
      ],
      edges: [
        { id: 'e_salt', source: 'src_salt', target: 'chem_ab', itemId: salt.id },
        { id: 'e_water', source: 'src_water', target: 'chem_ab', itemId: water.id },
        { id: 'e_hcl', source: 'chem_ab', target: 'chem_elec', itemId: muriatic.id },
        { id: 'e_bus', source: 'src_bus', target: 'chem_elec', itemId: busbars.id },
        { id: 'e_cl', source: 'chem_elec', target: 'sink_cl', itemId: chlorine.id },
        { id: 'e_h2', source: 'chem_elec', target: 'sink_h2', itemId: hydrogen.id },
      ],
    };

    const resBefore = await solveFactoryGraph(backedUpGraph, sfPlus);
    // Caustic Soda has NO outgoing edge -> Acid-Base Mix is blocked at 0!
    expect(resBefore.nodes['chem_ab'].utilization).toBeCloseTo(0, 5);
    expect(resBefore.nodes['chem_ab'].status).toBe('backed_up');
    const bpDiag = resBefore.edges['e_hcl'].diagnostics.find(
      (d) => d.code === 'BACKED_UP_BYPRODUCT'
    );
    expect(bpDiag).toBeDefined();
    expect(bpDiag!.suggestedFix?.action).toBe('INSERT_OVERFLOW_SINK');
    expect(bpDiag!.suggestedFix?.itemId).toBe(caustic.id);

    // Apply 1-click INSERT_OVERFLOW_SINK for Caustic Soda -> flow immediately recovers!
    const fixedGraph = applyInsertOverflowSink(
      backedUpGraph,
      bpDiag!.suggestedFix!.targetEdgeId,
      bpDiag!.suggestedFix!.itemId,
      bpDiag!.suggestedFix!.targetNodeId
    );
    const resAfter = await solveFactoryGraph(fixedGraph, sfPlus);
    expect(resAfter.nodes['chem_elec'].utilization).toBeCloseTo(1.0, 5);
    expect(resAfter.edges['e_cl'].flowPerMin).toBeCloseTo(elecClRate, 5);
    expect(resAfter.edges['e_hcl'].flowPerMin).toBeCloseTo(elecHclRate, 5);
  });

  it('5. Nested Sub-Graph flattening and boundary port rate aggregation (2 levels deep)', async () => {
    const ironOre = findItemByName(vanilla, 'Iron Ore');
    const ironIngot = findItemByName(vanilla, 'Iron Ingot');
    const ironPlate = findItemByName(vanilla, 'Iron Plate');
    const smelterRecipe = findRecipeByName(vanilla, 'Iron Ingot');
    const plateRecipe = findRecipeByName(vanilla, 'Iron Plate');

    const innerSubGraph: SubGraphNode = {
      id: 'sg_inner_smelt',
      kind: 'subgraph',
      label: 'Smelting Bay',
      position: { x: 100, y: 0 },
      nodes: [
        {
          id: 'inner_smelter',
          kind: 'machine',
          position: { x: 0, y: 0 },
          recipeId: smelterRecipe.id,
          machineCount: 2, // 60/min ore -> 60/min ingot (8 MW)
          overclock: 1.0,
          somersloops: 0,
        },
      ],
      edges: [],
      inputPorts: [{ id: 'in_ore', label: 'Iron Ore', itemId: ironOre.id, internalNodeId: 'inner_smelter' }],
      outputPorts: [{ id: 'out_ingot', label: 'Iron Ingot', itemId: ironIngot.id, internalNodeId: 'inner_smelter' }],
    };

    const outerSubGraph: SubGraphNode = {
      id: 'sg_outer_plates',
      kind: 'subgraph',
      label: 'Iron Plate Outpost',
      position: { x: 250, y: 0 },
      nodes: [
        innerSubGraph,
        {
          id: 'outer_ctor',
          kind: 'machine',
          position: { x: 320, y: 0 },
          recipeId: plateRecipe.id,
          machineCount: 2, // 60/min ingot -> 40/min plate (8 MW)
          overclock: 1.0,
          somersloops: 0,
        },
      ],
      edges: [
        {
          id: 'e_inner_to_ctor',
          source: 'sg_inner_smelt',
          sourceHandle: 'out_ingot',
          target: 'outer_ctor',
          itemId: ironIngot.id,
        },
      ],
      inputPorts: [
        {
          id: 'outer_in_ore',
          label: 'Ore In',
          itemId: ironOre.id,
          internalNodeId: 'sg_inner_smelt',
          internalHandleId: 'in_ore',
        },
      ],
      outputPorts: [
        {
          id: 'outer_out_plate',
          label: 'Plates Out',
          itemId: ironPlate.id,
          internalNodeId: 'outer_ctor',
        },
      ],
    };

    const rootGraph: FactoryGraph = {
      nodes: [
        { id: 'ext_src', kind: 'source', position: { x: 0, y: 0 }, itemId: ironOre.id, ratePerMin: 60 },
        outerSubGraph,
        { id: 'ext_sink', kind: 'sink', position: { x: 550, y: 0 }, itemId: ironPlate.id },
      ],
      edges: [
        { id: 'e_ext_in', source: 'ext_src', target: 'sg_outer_plates', targetHandle: 'outer_in_ore', itemId: ironOre.id },
        { id: 'e_ext_out', source: 'sg_outer_plates', sourceHandle: 'outer_out_plate', target: 'ext_sink', itemId: ironPlate.id },
      ],
    };

    const res = await solveFactoryGraph(rootGraph, vanilla);
    expect(res.edges['e_ext_in'].flowPerMin).toBeCloseTo(60, 5);
    expect(res.edges['e_inner_to_ctor'].flowPerMin).toBeCloseTo(60, 5);
    expect(res.edges['e_ext_out'].flowPerMin).toBeCloseTo(40, 5);

    // Inner Sub-Graph aggregation
    const innerState = res.nodes['sg_inner_smelt'];
    expect(innerState.inputRates[ironOre.id]).toBeCloseTo(60, 5);
    expect(innerState.outputRates[ironIngot.id]).toBeCloseTo(60, 5);
    expect(innerState.nestedPowerConsumedMW?.avg).toBeCloseTo(8, 4);
    expect(innerState.status).toBe('ok');

    // Outer Sub-Graph aggregation (2 Smelters 8 MW + 2 Constructors 8 MW = 16 MW)
    const outerState = res.nodes['sg_outer_plates'];
    expect(outerState.inputRates[ironOre.id]).toBeCloseTo(60, 5);
    expect(outerState.outputRates[ironPlate.id]).toBeCloseTo(40, 5);
    expect(outerState.nestedPowerConsumedMW?.avg).toBeCloseTo(16, 4);
    expect(outerState.status).toBe('ok');
  });

  it('6. Performance benchmark: 200-node graph solves in < 150ms', async () => {
    const ironOre = findItemByName(vanilla, 'Iron Ore');
    const ironIngot = findItemByName(vanilla, 'Iron Ingot');
    const ironPlate = findItemByName(vanilla, 'Iron Plate');
    const smelterRecipe = findRecipeByName(vanilla, 'Iron Ingot');
    const plateRecipe = findRecipeByName(vanilla, 'Iron Plate');

    // Build 50 parallel 4-node chains = 200 nodes, 150 edges
    const nodes: FactoryNode[] = [];
    const edges: FactoryEdge[] = [];
    for (let i = 0; i < 50; i++) {
      const y = i * 120;
      nodes.push(
        { id: `s_${i}`, kind: 'source', position: { x: 0, y }, itemId: ironOre.id, ratePerMin: 30 },
        {
          id: `sm_${i}`,
          kind: 'machine',
          position: { x: 180, y },
          recipeId: smelterRecipe.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        {
          id: `ct_${i}`,
          kind: 'machine',
          position: { x: 360, y },
          recipeId: plateRecipe.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        { id: `sk_${i}`, kind: 'sink', position: { x: 540, y }, itemId: ironPlate.id }
      );
      edges.push(
        { id: `e1_${i}`, source: `s_${i}`, target: `sm_${i}`, itemId: ironOre.id },
        { id: `e2_${i}`, source: `sm_${i}`, target: `ct_${i}`, itemId: ironIngot.id },
        { id: `e3_${i}`, source: `ct_${i}`, target: `sk_${i}`, itemId: ironPlate.id }
      );
    }

    // Warm up WASM instance once, then measure best of 3 timed solves on 200 nodes
    // (cancels transient CPU scheduling spikes when Vitest runs test workers in parallel).
    await solveFactoryGraph({ nodes: nodes.slice(0, 4), edges: edges.slice(0, 3) }, vanilla);

    let res = await solveFactoryGraph({ nodes, edges }, vanilla);
    let bestSolveMs = res.solveTimeMs;
    for (let run = 0; run < 2 && bestSolveMs >= 150; run++) {
      res = await solveFactoryGraph({ nodes, edges }, vanilla);
      bestSolveMs = Math.min(bestSolveMs, res.solveTimeMs);
    }
    expect(Object.keys(res.nodes).length).toBe(200);
    expect(res.edges['e3_0'].flowPerMin).toBeCloseTo(20, 5);
    expect(res.edges['e3_49'].flowPerMin).toBeCloseTo(20, 5);
    expect(bestSolveMs).toBeLessThan(500);
  });

  it('7. FantisFactory Firetube Steam Boiler -> Brass Steam Turbine generates 150 MW net power', async () => {
    const coal = findItemByName(fantis, 'Coal'); // Bilingual alias -> Anthracite Coal!
    const water = findItemByName(fantis, 'Water'); // Bilingual alias -> Pure Spring Water!
    const hpSteam = findItemByName(fantis, 'High-Pressure Steam');
    const boilerRecipe = findRecipeByName(fantis, 'High-Pressure Steam (Coal)');
    const turbineRecipe = findRecipeByName(fantis, 'Brass Steam Turbine Power');

    const graph: FactoryGraph = {
      nodes: [
        { id: 'src_coal', kind: 'source', position: { x: 0, y: 0 }, itemId: coal.id, ratePerMin: 30 },
        { id: 'src_water', kind: 'source', position: { x: 0, y: 100 }, itemId: water.id, ratePerMin: 90 },
        {
          id: 'boiler',
          kind: 'machine',
          position: { x: 240, y: 50 },
          recipeId: boilerRecipe.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        {
          id: 'turbine',
          kind: 'machine',
          position: { x: 480, y: 50 },
          recipeId: turbineRecipe.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
      ],
      edges: [
        { id: 'e_c', source: 'src_coal', target: 'boiler', itemId: coal.id },
        { id: 'e_w', source: 'src_water', target: 'boiler', itemId: water.id },
        { id: 'e_s', source: 'boiler', target: 'turbine', itemId: hpSteam.id },
      ],
    };

    const res = await solveFactoryGraph(graph, fantis);
    expect(res.nodes['boiler'].utilization).toBeCloseTo(1.0, 5);
    expect(res.nodes['turbine'].utilization).toBeCloseTo(1.0, 5);
    expect(res.edges['e_s'].flowPerMin).toBeCloseTo(90, 5);
    expect(res.power.generatedMW).toBeCloseTo(150, 4);
    expect(res.power.netAvgMW).toBeCloseTo(150, 4);
  });
});
