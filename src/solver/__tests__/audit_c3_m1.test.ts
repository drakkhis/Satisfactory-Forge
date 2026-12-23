import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FactoryGraph } from '../../types/graph';
import type { ModProfile, ModProfileId } from '../../types/profile';
import { solveFactoryGraph } from '../engine';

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

describe('Audit C3 & M1: LP Objective Formulation, Neutral Cycles, and Zero-Count / Somersloop Accounting', () => {
  const vanilla = loadProfile('vanilla');

  it('C3-A: high-volume Overflow Sinks (40,000/min HOR, 27,000/min Smelter, 100x autoScale HOR) never flip negative and shut machines down', async () => {
    const horRec = findRecipeByName(vanilla, 'Alternate: Heavy Oil Residue'); // 30 Oil -> 40 HOR + 20 Resin
    const smelterRec = findRecipeByName(vanilla, 'Iron Ingot'); // 30 Ore -> 30 Ingot

    // 1. Fixed 1000x HOR alt -> 40,000/min HOR into Overflow Sink + 20,000/min Resin into normal Sink
    const fixedHorGraph: FactoryGraph = {
      nodes: [
        { id: 's_oil', kind: 'source', position: { x: 0, y: 0 }, itemId: 'crude_oil', ratePerMin: 30000 },
        {
          id: 'm_hor',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: horRec.id,
          machineCount: 1000,
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_hor', kind: 'sink', position: { x: 450, y: -60 }, itemId: 'heavy_oil_residue', isOverflowSink: true },
        { id: 'sk_res', kind: 'sink', position: { x: 450, y: 60 }, itemId: 'polymer_resin' },
      ],
      edges: [
        { id: 'e_oil', source: 's_oil', target: 'm_hor', itemId: 'crude_oil' },
        { id: 'e_hor', source: 'm_hor', target: 'sk_hor', itemId: 'heavy_oil_residue' },
        { id: 'e_res', source: 'm_hor', target: 'sk_res', itemId: 'polymer_resin' },
      ],
    };
    const horSolved = await solveFactoryGraph(fixedHorGraph, vanilla);
    expect(horSolved.status).toBe('optimal');
    expect(horSolved.nodes['m_hor'].utilization).toBeCloseTo(1, 5);
    expect(horSolved.edges['e_hor'].flowPerMin).toBeCloseTo(40000, 2);
    expect(horSolved.edges['e_res'].flowPerMin).toBeCloseTo(20000, 2);

    // 2. Fixed 900x Smelter -> 27,000/min Iron Ingot directly into an Overflow Sink
    const smelterOverflowGraph: FactoryGraph = {
      nodes: [
        { id: 's_ore', kind: 'source', position: { x: 0, y: 0 }, itemId: 'iron_ore', ratePerMin: 27000 },
        {
          id: 'm_smelt',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: smelterRec.id,
          machineCount: 900,
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_ovf', kind: 'sink', position: { x: 450, y: 0 }, itemId: 'iron_ingot', isOverflowSink: true },
      ],
      edges: [
        { id: 'e_in', source: 's_ore', target: 'm_smelt', itemId: 'iron_ore' },
        { id: 'e_out', source: 'm_smelt', target: 'sk_ovf', itemId: 'iron_ingot' },
      ],
    };
    const smeltSolved = await solveFactoryGraph(smelterOverflowGraph, vanilla);
    expect(smeltSolved.status).toBe('optimal');
    expect(smeltSolved.nodes['m_smelt'].utilization).toBeCloseTo(1, 5);
    expect(smeltSolved.edges['e_out'].flowPerMin).toBeCloseTo(27000, 2);

    // 3. Auto-scale HOR alt anchored by 3,000/min Crude Oil -> 100x machines, 4,000/min HOR overflow + 2,000/min Resin
    const autoHorGraph: FactoryGraph = {
      nodes: [
        { id: 's_oil', kind: 'source', position: { x: 0, y: 0 }, itemId: 'crude_oil', ratePerMin: 3000 },
        {
          id: 'm_hor_auto',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: horRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
          autoScale: true,
        },
        { id: 'sk_hor', kind: 'sink', position: { x: 450, y: -60 }, itemId: 'heavy_oil_residue', isOverflowSink: true },
        { id: 'sk_res', kind: 'sink', position: { x: 450, y: 60 }, itemId: 'polymer_resin' },
      ],
      edges: [
        { id: 'e_oil', source: 's_oil', target: 'm_hor_auto', itemId: 'crude_oil' },
        { id: 'e_hor', source: 'm_hor_auto', target: 'sk_hor', itemId: 'heavy_oil_residue' },
        { id: 'e_res', source: 'm_hor_auto', target: 'sk_res', itemId: 'polymer_resin' },
      ],
    };
    const autoHorSolved = await solveFactoryGraph(autoHorGraph, vanilla);
    expect(autoHorSolved.status).toBe('optimal');
    expect(autoHorSolved.nodes['m_hor_auto'].computedMachineCount).toBeCloseTo(100, 3);
    expect(autoHorSolved.edges['e_hor'].flowPerMin).toBeCloseTo(4000, 2);
    expect(autoHorSolved.edges['e_res'].flowPerMin).toBeCloseTo(2000, 2);
  });

  it('C3-B: additive edge modifiers stop autoSupply -> Priority Splitter -> Overflow Sink from flooding to 1e8 and preserve Priority Merger targeting', async () => {
    const smelterRec = findRecipeByName(vanilla, 'Iron Ingot'); // 30/min ore

    // 1. autoSupply Source -> Priority Splitter -> [PRI: 1x Smelter (30/min), OVF: Overflow Sink]
    const psOverflowGraph: FactoryGraph = {
      nodes: [
        { id: 's_auto', kind: 'source', position: { x: 0, y: 0 }, itemId: 'iron_ore', ratePerMin: 60, autoSupply: true },
        { id: 'ps', kind: 'priority_splitter', position: { x: 180, y: 0 }, itemId: 'iron_ore' },
        {
          id: 'm1',
          kind: 'machine',
          position: { x: 380, y: -60 },
          recipeId: smelterRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_ovf', kind: 'sink', position: { x: 380, y: 80 }, itemId: 'iron_ore', isOverflowSink: true },
      ],
      edges: [
        { id: 'e_in', source: 's_auto', target: 'ps', itemId: 'iron_ore' },
        { id: 'e_pri', source: 'ps', sourceHandle: 'out-priority', priority: 'primary', target: 'm1', itemId: 'iron_ore' },
        { id: 'e_ovf', source: 'ps', sourceHandle: 'out-overflow', priority: 'secondary', target: 'sk_ovf', itemId: 'iron_ore' },
      ],
    };
    const psSolved = await solveFactoryGraph(psOverflowGraph, vanilla);
    expect(psSolved.status).toBe('optimal');
    expect(psSolved.edges['e_pri'].flowPerMin).toBeCloseTo(30, 4);
    expect(psSolved.edges['e_ovf'].flowPerMin).toBeCloseTo(0, 4);
    expect(psSolved.edges['e_in'].flowPerMin).toBeCloseTo(30, 4);

    // 2. Priority Splitter [OVF] -> Priority Merger [PRI] must NOT lose Priority Merger preference to [SEC]
    const psToPmGraph: FactoryGraph = {
      nodes: [
        { id: 's1', kind: 'source', position: { x: 0, y: 0 }, itemId: 'iron_ore', ratePerMin: 100 },
        { id: 'ps', kind: 'priority_splitter', position: { x: 160, y: 0 }, itemId: 'iron_ore' },
        { id: 'sk_cap', kind: 'sink', position: { x: 360, y: -80 }, itemId: 'iron_ore', rateCapPerMin: 40 },
        { id: 's2', kind: 'source', position: { x: 160, y: 120 }, itemId: 'iron_ore', ratePerMin: 100 },
        { id: 'pm', kind: 'priority_merger', position: { x: 360, y: 60 }, itemId: 'iron_ore' },
        { id: 'sk_out', kind: 'sink', position: { x: 540, y: 60 }, itemId: 'iron_ore', rateCapPerMin: 80 },
      ],
      edges: [
        { id: 'e_s1', source: 's1', target: 'ps', itemId: 'iron_ore' },
        { id: 'e_ps_pri', source: 'ps', sourceHandle: 'out-priority', priority: 'primary', target: 'sk_cap', itemId: 'iron_ore' },
        { id: 'e_ps_ovf_pm_pri', source: 'ps', sourceHandle: 'out-overflow', target: 'pm', targetHandle: 'in-priority', itemId: 'iron_ore' },
        { id: 'e_s2_pm_sec', source: 's2', target: 'pm', targetHandle: 'in-secondary', priority: 'secondary', itemId: 'iron_ore' },
        { id: 'e_pm_out', source: 'pm', target: 'sk_out', itemId: 'iron_ore' },
      ],
    };
    const psPmSolved = await solveFactoryGraph(psToPmGraph, vanilla);
    expect(psPmSolved.edges['e_ps_pri'].flowPerMin).toBeCloseTo(40, 4);
    expect(psPmSolved.edges['e_ps_ovf_pm_pri'].flowPerMin).toBeCloseTo(60, 4);
    expect(psPmSolved.edges['e_s2_pm_sec'].flowPerMin).toBeCloseTo(20, 4);
  });

  it('C3-C: Priority Merger [PRI] recycled loop beats upstream fixed [SEC] machine even when [PRI] has an Overflow Sink escape', async () => {
    const aluminaRec = findRecipeByName(vanilla, 'Alumina Solution'); // 120 Bauxite + 180 Water -> 120 Alumina + 50 Silica
    const scrapRec = findRecipeByName(vanilla, 'Aluminum Scrap'); // 240 Alumina + 120 Coal -> 360 Scrap + 120 Water (at 0.5x: 120 Alumina -> 60 Water)
    const unpWaterRec = findRecipeByName(vanilla, 'Unpackage Water'); // 120 Packaged Water -> 120 Water + 120 Canister

    // 0.5x Scrap produces 60/min Recycled Water -> Splitter -> [PM[PRI], Overflow Sink].
    // 2x Unpackage Water (240/min capacity) feeds PM[SEC].
    // 1x Alumina Solution needs 180/min Water -> MUST take 60/min from [PRI] (0 overflow!) + 120/min from [SEC] (Unpackage util = 0.5).
    const graph: FactoryGraph = {
      nodes: [
        { id: 's_baux', kind: 'source', position: { x: 0, y: 0 }, itemId: 'bauxite', ratePerMin: 120 },
        { id: 's_coal', kind: 'source', position: { x: 300, y: -120 }, itemId: 'coal', ratePerMin: 60 },
        { id: 's_pw', kind: 'source', position: { x: 0, y: 200 }, itemId: 'packaged_water', ratePerMin: 240 },
        {
          id: 'm_unp',
          kind: 'machine',
          position: { x: 180, y: 200 },
          recipeId: unpWaterRec.id,
          machineCount: 2, // 240/min Water + 240/min Canister
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_can', kind: 'sink', position: { x: 380, y: 280 }, itemId: 'empty_canister' },
        { id: 'pm', kind: 'priority_merger', position: { x: 360, y: 100 }, itemId: 'water' },
        {
          id: 'm_alum',
          kind: 'machine',
          position: { x: 540, y: 40 },
          recipeId: aluminaRec.id,
          machineCount: 1, // demands 180/min Water
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_sil', kind: 'sink', position: { x: 740, y: -60 }, itemId: 'silica' },
        {
          id: 'm_scrap',
          kind: 'machine',
          position: { x: 760, y: 60 },
          recipeId: scrapRec.id,
          machineCount: 0.5, // outputs 60/min Recycled Water
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_scrap', kind: 'sink', position: { x: 960, y: 40 }, itemId: 'aluminum_scrap' },
        { id: 'sp_rec', kind: 'splitter', position: { x: 560, y: 180 }, itemId: 'water' },
        { id: 'sk_ovf', kind: 'sink', position: { x: 760, y: 240 }, itemId: 'water', isOverflowSink: true },
      ],
      edges: [
        { id: 'e_baux', source: 's_baux', target: 'm_alum', itemId: 'bauxite' },
        { id: 'e_pw', source: 's_pw', target: 'm_unp', itemId: 'packaged_water' },
        { id: 'e_can', source: 'm_unp', target: 'sk_can', itemId: 'empty_canister' },
        { id: 'e_fresh', source: 'm_unp', target: 'pm', targetHandle: 'in-secondary', priority: 'secondary', itemId: 'water' },
        { id: 'e_pm_out', source: 'pm', target: 'm_alum', itemId: 'water' },
        { id: 'e_sil', source: 'm_alum', target: 'sk_sil', itemId: 'silica' },
        { id: 'e_as', source: 'm_alum', target: 'm_scrap', itemId: 'alumina_solution' },
        { id: 'e_coal', source: 's_coal', target: 'm_scrap', itemId: 'coal' },
        { id: 'e_sc_out', source: 'm_scrap', target: 'sk_scrap', itemId: 'aluminum_scrap' },
        { id: 'e_rec_sp', source: 'm_scrap', target: 'sp_rec', itemId: 'water' },
        { id: 'e_rec', source: 'sp_rec', target: 'pm', targetHandle: 'in-priority', priority: 'primary', itemId: 'water' },
        { id: 'e_ovf', source: 'sp_rec', target: 'sk_ovf', itemId: 'water' },
      ],
    };

    const solved = await solveFactoryGraph(graph, vanilla);
    expect(solved.status).toBe('optimal');
    expect(solved.nodes['m_alum'].utilization).toBeCloseTo(1, 4);
    expect(solved.nodes['m_scrap'].utilization).toBeCloseTo(1, 4);
    expect(solved.edges['e_rec'].flowPerMin).toBeCloseTo(60, 3);
    expect(solved.edges['e_ovf'].flowPerMin).toBeCloseTo(0, 3);
    expect(solved.edges['e_fresh'].flowPerMin).toBeCloseTo(120, 3);
    expect(solved.nodes['m_unp'].utilization).toBeCloseTo(0.5, 4);
  });

  it('C3-D: neutral fixed and autoScale Packager <-> Unpackager cycles neither run perpetually nor explode to 1,000,000', async () => {
    const packWaterRec = findRecipeByName(vanilla, 'Packaged Water'); // 60 Water + 60 Canister -> 60 Packaged Water
    const unpWaterRec = findRecipeByName(vanilla, 'Unpackage Water'); // 120 Packaged Water -> 120 Water + 120 Canister

    // 1. Isolated fixed Packager <-> Unpackager (zero external supply, zero external sink) -> must solve to 0
    const isolatedFixed: FactoryGraph = {
      nodes: [
        { id: 'm_pack', kind: 'machine', position: { x: 0, y: 0 }, recipeId: packWaterRec.id, machineCount: 1, overclock: 1, somersloops: 0 },
        { id: 'm_unp', kind: 'machine', position: { x: 240, y: 0 }, recipeId: unpWaterRec.id, machineCount: 0.5, overclock: 1, somersloops: 0 },
      ],
      edges: [
        { id: 'e_pw', source: 'm_pack', target: 'm_unp', itemId: 'packaged_water' },
        { id: 'e_w', source: 'm_unp', target: 'm_pack', itemId: 'water' },
        { id: 'e_ec', source: 'm_unp', target: 'm_pack', itemId: 'empty_canister' },
      ],
    };
    const isoSolved = await solveFactoryGraph(isolatedFixed, vanilla);
    expect(isoSolved.nodes['m_pack'].utilization).toBe(0);
    expect(isoSolved.nodes['m_unp'].utilization).toBe(0);
    expect(isoSolved.edges['e_pw'].flowPerMin).toBe(0);

    // 1b. Zero-supply fixed Packager <-> Unpackager even with an external Water Sink attached -> still 0!
    const zeroSupplyWithSink: FactoryGraph = {
      nodes: [
        { id: 'm_pack', kind: 'machine', position: { x: 0, y: 0 }, recipeId: packWaterRec.id, machineCount: 1, overclock: 1, somersloops: 0 },
        { id: 'm_unp', kind: 'machine', position: { x: 240, y: 0 }, recipeId: unpWaterRec.id, machineCount: 0.5, overclock: 1, somersloops: 0 },
        { id: 'sp_w', kind: 'splitter', position: { x: 420, y: 0 }, itemId: 'water' },
        { id: 'sk_w', kind: 'sink', position: { x: 600, y: 0 }, itemId: 'water' },
      ],
      edges: [
        { id: 'e_pw', source: 'm_pack', target: 'm_unp', itemId: 'packaged_water' },
        { id: 'e_ec', source: 'm_unp', target: 'm_pack', itemId: 'empty_canister' },
        { id: 'e_uw', source: 'm_unp', target: 'sp_w', itemId: 'water' },
        { id: 'e_rw', source: 'sp_w', target: 'm_pack', itemId: 'water' },
        { id: 'e_out', source: 'sp_w', target: 'sk_w', itemId: 'water' },
      ],
    };
    const zsSinkSolved = await solveFactoryGraph(zeroSupplyWithSink, vanilla);
    expect(zsSinkSolved.nodes['m_pack'].utilization).toBe(0);
    expect(zsSinkSolved.nodes['m_unp'].utilization).toBe(0);
    expect(zsSinkSolved.edges['e_pw'].flowPerMin).toBe(0);
    expect(zsSinkSolved.edges['e_out'].flowPerMin).toBe(0);

    // 2. Anchored source + autoScale Packager <-> Unpackager with NO external sink -> must NOT blow up to 1e6
    const autoNoSink: FactoryGraph = {
      nodes: [
        { id: 's_w', kind: 'source', position: { x: 0, y: 0 }, itemId: 'water', ratePerMin: 60 },
        { id: 'pm', kind: 'priority_merger', position: { x: 160, y: 0 }, itemId: 'water' },
        { id: 'm_pack', kind: 'machine', position: { x: 340, y: 0 }, recipeId: packWaterRec.id, machineCount: 1, overclock: 1, somersloops: 0, autoScale: true },
        { id: 'm_unp', kind: 'machine', position: { x: 580, y: 0 }, recipeId: unpWaterRec.id, machineCount: 1, overclock: 1, somersloops: 0, autoScale: true },
      ],
      edges: [
        { id: 'e_sw', source: 's_w', target: 'pm', targetHandle: 'in-secondary', priority: 'secondary', itemId: 'water' },
        { id: 'e_rw', source: 'm_unp', target: 'pm', targetHandle: 'in-priority', priority: 'primary', itemId: 'water' },
        { id: 'e_mw', source: 'pm', target: 'm_pack', itemId: 'water' },
        { id: 'e_pw', source: 'm_pack', target: 'm_unp', itemId: 'packaged_water' },
        { id: 'e_ec', source: 'm_unp', target: 'm_pack', itemId: 'empty_canister' },
      ],
    };
    const autoNoSinkSolved = await solveFactoryGraph(autoNoSink, vanilla);
    expect(autoNoSinkSolved.nodes['m_pack'].computedMachineCount).toBe(0);
    expect(autoNoSinkSolved.nodes['m_unp'].computedMachineCount).toBe(0);
    expect(autoNoSinkSolved.edges['e_pw'].flowPerMin).toBe(0);

    // 3. Anchored source + external Water Sink through autoScale Packager <-> Unpackager with recycle branch:
    //    MUST stay bounded by external boundary flow (60/min -> 1x Packager, 0.5x Unpackager, 0 recycle, NEVER 1e6!)
    const autoWithSink: FactoryGraph = {
      nodes: [
        { id: 's_w', kind: 'source', position: { x: 0, y: 0 }, itemId: 'water', ratePerMin: 60 },
        { id: 'pm', kind: 'priority_merger', position: { x: 160, y: 0 }, itemId: 'water' },
        { id: 'm_pack', kind: 'machine', position: { x: 340, y: 0 }, recipeId: packWaterRec.id, machineCount: 1, overclock: 1, somersloops: 0, autoScale: true },
        { id: 'm_unp', kind: 'machine', position: { x: 580, y: 0 }, recipeId: unpWaterRec.id, machineCount: 1, overclock: 1, somersloops: 0, autoScale: true },
        { id: 'sp_w', kind: 'splitter', position: { x: 760, y: 0 }, itemId: 'water' },
        { id: 'sk_w', kind: 'sink', position: { x: 940, y: 0 }, itemId: 'water' },
      ],
      edges: [
        { id: 'e_sw', source: 's_w', target: 'pm', targetHandle: 'in-secondary', priority: 'secondary', itemId: 'water' },
        { id: 'e_rw', source: 'sp_w', target: 'pm', targetHandle: 'in-priority', priority: 'primary', itemId: 'water' },
        { id: 'e_mw', source: 'pm', target: 'm_pack', itemId: 'water' },
        { id: 'e_pw', source: 'm_pack', target: 'm_unp', itemId: 'packaged_water' },
        { id: 'e_ec', source: 'm_unp', target: 'm_pack', itemId: 'empty_canister' },
        { id: 'e_uw', source: 'm_unp', target: 'sp_w', itemId: 'water' },
        { id: 'e_out', source: 'sp_w', target: 'sk_w', itemId: 'water' },
      ],
    };
    const autoSinkSolved = await solveFactoryGraph(autoWithSink, vanilla);
    expect(autoSinkSolved.status).toBe('optimal');
    expect(autoSinkSolved.nodes['m_pack'].computedMachineCount).toBeCloseTo(1, 3);
    expect(autoSinkSolved.nodes['m_unp'].computedMachineCount).toBeCloseTo(0.5, 3);
    expect(autoSinkSolved.edges['e_sw'].flowPerMin).toBeCloseTo(60, 3);
    expect(autoSinkSolved.edges['e_out'].flowPerMin).toBeCloseTo(60, 3);
    expect(autoSinkSolved.edges['e_rw'].flowPerMin).toBeCloseTo(0, 3);

    // 4. Productive autoScale Alumina <-> Scrap water loop still runs at full exact capacity (not zeroed by cycle penalty!)
    const sloppyRec = findRecipeByName(vanilla, 'Alternate: Sloppy Alumina'); // 200 Baux + 200 Water -> 240 Alumina
    const scrapRec = findRecipeByName(vanilla, 'Aluminum Scrap'); // 240 Alumina + 120 Coal -> 360 Scrap + 120 Water
    const productiveAutoLoop: FactoryGraph = {
      nodes: [
        { id: 's_baux', kind: 'source', position: { x: 0, y: 0 }, itemId: 'bauxite', ratePerMin: 200 },
        { id: 's_coal', kind: 'source', position: { x: 240, y: -120 }, itemId: 'coal', ratePerMin: 120 },
        { id: 's_w', kind: 'source', position: { x: 0, y: 120 }, itemId: 'water', ratePerMin: 120, autoSupply: true },
        { id: 'pm_w', kind: 'priority_merger', position: { x: 180, y: 120 }, itemId: 'water' },
        { id: 'm_alum', kind: 'machine', position: { x: 360, y: 60 }, recipeId: sloppyRec.id, machineCount: 1, overclock: 1, somersloops: 0, autoScale: true },
        { id: 'm_scrap', kind: 'machine', position: { x: 600, y: 60 }, recipeId: scrapRec.id, machineCount: 1, overclock: 1, somersloops: 0, autoScale: true },
        { id: 'sk_scrap', kind: 'sink', position: { x: 840, y: 60 }, itemId: 'aluminum_scrap' },
      ],
      edges: [
        { id: 'e_bx', source: 's_baux', target: 'm_alum', itemId: 'bauxite' },
        { id: 'e_fw', source: 's_w', target: 'pm_w', targetHandle: 'in-secondary', priority: 'secondary', itemId: 'water' },
        { id: 'e_rw', source: 'm_scrap', target: 'pm_w', targetHandle: 'in-priority', priority: 'primary', itemId: 'water' },
        { id: 'e_mw', source: 'pm_w', target: 'm_alum', itemId: 'water' },
        { id: 'e_as', source: 'm_alum', target: 'm_scrap', itemId: 'alumina_solution' },
        { id: 'e_cl', source: 's_coal', target: 'm_scrap', itemId: 'coal' },
        { id: 'e_out', source: 'm_scrap', target: 'sk_scrap', itemId: 'aluminum_scrap' },
      ],
    };
    const prodLoopSolved = await solveFactoryGraph(productiveAutoLoop, vanilla);
    expect(prodLoopSolved.status).toBe('optimal');
    expect(prodLoopSolved.nodes['m_alum'].computedMachineCount).toBeCloseTo(1, 3);
    expect(prodLoopSolved.nodes['m_scrap'].computedMachineCount).toBeCloseTo(1, 3);
    expect(prodLoopSolved.edges['e_rw'].flowPerMin).toBeCloseTo(120, 3);
    expect(prodLoopSolved.edges['e_fw'].flowPerMin).toBeCloseTo(80, 3);
    expect(prodLoopSolved.edges['e_out'].flowPerMin).toBeCloseTo(360, 3);
  });

  it('M1: machineCount: 0 yields 0 flow/MW/sloops, idle autoScale adds 0 ghost sloops, fractional machines count integer physical sloops, and purityCounts syncs without constraints', async () => {
    const plateRec = findRecipeByName(vanilla, 'Iron Plate'); // Constructor: 1 sloop slot, 4 MW
    const minerMk2Rec = Object.values(vanilla.recipes).find(
      (r) => r.machineId === 'miner_mk_2' && r.outputs.some((o) => o.itemId === 'iron_ore')
    )!;

    // 1. Fixed machineCount: 0 with somersloops: 1 -> 0 flow, 0 MW, 0 sloops, buildCount 0, status idle
    const zeroGraph: FactoryGraph = {
      nodes: [
        { id: 'src', kind: 'source', position: { x: 0, y: 0 }, itemId: 'iron_ingot', ratePerMin: 60 },
        {
          id: 'm_zero',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: plateRec.id,
          machineCount: 0,
          overclock: 2.0,
          somersloops: 1,
        },
        { id: 'sk', kind: 'sink', position: { x: 400, y: 0 }, itemId: 'iron_plate' },
      ],
      edges: [
        { id: 'e_in', source: 'src', target: 'm_zero', itemId: 'iron_ingot' },
        { id: 'e_out', source: 'm_zero', target: 'sk', itemId: 'iron_plate' },
      ],
    };
    const zeroSolved = await solveFactoryGraph(zeroGraph, vanilla);
    expect(zeroSolved.edges['e_in'].flowPerMin).toBe(0);
    expect(zeroSolved.edges['e_out'].flowPerMin).toBe(0);
    expect(zeroSolved.nodes['m_zero'].utilization).toBe(0);
    expect(zeroSolved.nodes['m_zero'].effectiveSpeed).toBe(0);
    expect(zeroSolved.nodes['m_zero'].status).toBe('idle');
    expect(zeroSolved.nodes['m_zero'].powerConsumedMW.avg).toBe(0);
    expect(zeroSolved.power.consumedAvgMW).toBe(0);
    expect(zeroSolved.power.totalSomersloops).toBe(0);
    expect(zeroSolved.power.totalPowerShards).toBe(0);
    expect(zeroSolved.machineSummary.find((m) => m.machineId === 'constructor')?.buildCount).toBe(0);

    // 2. Idle autoScale Constructor (somersloops: 1, computedMachineCount: 0) + active 0.5x fixed Constructor (somersloops: 1)
    //    -> totalSomersloops must be 1 (NOT 1.5!), matching physical buildCount = 1.
    const sloopGraph: FactoryGraph = {
      nodes: [
        { id: 's_zero', kind: 'source', position: { x: 0, y: 0 }, itemId: 'iron_ingot', ratePerMin: 0 },
        {
          id: 'm_idle_auto',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: plateRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 1,
          autoScale: true,
        },
        { id: 'sk_idle', kind: 'sink', position: { x: 400, y: 0 }, itemId: 'iron_plate' },
        { id: 's_half', kind: 'source', position: { x: 0, y: 160 }, itemId: 'iron_ingot', ratePerMin: 30 },
        {
          id: 'm_half',
          kind: 'machine',
          position: { x: 200, y: 160 },
          recipeId: plateRec.id,
          machineCount: 0.5,
          overclock: 1,
          somersloops: 1,
        },
        { id: 'sk_half', kind: 'sink', position: { x: 400, y: 160 }, itemId: 'iron_plate' },
      ],
      edges: [
        { id: 'e1', source: 's_zero', target: 'm_idle_auto', itemId: 'iron_ingot' },
        { id: 'e2', source: 'm_idle_auto', target: 'sk_idle', itemId: 'iron_plate' },
        { id: 'e3', source: 's_half', target: 'm_half', itemId: 'iron_ingot' },
        { id: 'e4', source: 'm_half', target: 'sk_half', itemId: 'iron_plate' },
      ],
    };
    const sloopSolved = await solveFactoryGraph(sloopGraph, vanilla);
    expect(sloopSolved.nodes['m_idle_auto'].computedMachineCount).toBe(0);
    expect(sloopSolved.nodes['m_idle_auto'].status).toBe('idle');
    expect(sloopSolved.nodes['m_half'].utilization).toBeCloseTo(1, 4);
    expect(sloopSolved.power.totalSomersloops).toBe(1);
    expect(sloopSolved.machineSummary.find((m) => m.machineId === 'constructor')?.buildCount).toBe(1);

    // 3. Unconditional normalizeMachineNode: purityCounts syncs machineCount even when options.constraints is omitted
    const purityGraph: FactoryGraph = {
      nodes: [
        {
          id: 'm_miner',
          kind: 'machine',
          position: { x: 0, y: 0 },
          recipeId: minerMk2Rec.id,
          machineCount: 1, // stale count — purityCounts totals 4 machines (1 impure + 2 normal + 1 pure)
          purityCounts: { impure: 1, normal: 2, pure: 1 },
          overclock: 1,
          somersloops: 0,
        },
        { id: 'sk_ore', kind: 'sink', position: { x: 260, y: 0 }, itemId: 'iron_ore' },
      ],
      edges: [{ id: 'e_ore', source: 'm_miner', target: 'sk_ore', itemId: 'iron_ore' }],
    };
    // Call with NO options.constraints
    const puritySolved = await solveFactoryGraph(purityGraph, vanilla);
    // Miner Mk.2 base normal = 120/min -> 1*60 + 2*120 + 1*240 = 540/min, buildCount = 4
    expect(puritySolved.edges['e_ore'].flowPerMin).toBeCloseTo(540, 3);
    expect(puritySolved.machineSummary.find((m) => m.machineId === 'miner_mk_2')?.buildCount).toBe(4);
  });
});
