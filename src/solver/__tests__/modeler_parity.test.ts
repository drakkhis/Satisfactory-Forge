import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FactoryGraph } from '../../types/graph';
import type { ModProfile } from '../../types/profile';
import { solveFactoryGraph } from '../engine';
import { powerShardsPerMachine, roundUpAndUnderclock } from '../../utils/overclock';
import { autoLayoutGraph } from '../../utils/layout';
import { useFactoryStore } from '../../store/factoryStore';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../../public');
const vanilla = JSON.parse(
  fs.readFileSync(path.join(PUBLIC_DIR, 'profiles/vanilla/profile.json'), 'utf-8')
) as ModProfile;

function findItem(name: string) {
  const it = Object.values(vanilla.items).find(
    (x) => x.name.toLowerCase() === name.toLowerCase()
  );
  if (!it) throw new Error(`Item not found: ${name}`);
  return it;
}

function findRecipe(name: string) {
  const r = Object.values(vanilla.recipes).find(
    (x) => x.name.toLowerCase() === name.toLowerCase()
  );
  if (!r) throw new Error(`Recipe not found: ${name}`);
  return r;
}

describe('Satisfactory Modeler Parity Features (Tiers 1 & 2)', () => {
  it('1. Priority Splitter saturates PRI output first and sends only surplus to OVF', async () => {
    const ironOre = findItem('Iron Ore');
    const smelterRec = findRecipe('Iron Ingot'); // consumes 30/min

    // 50/min Iron Ore -> Priority Splitter -> PRI: 1 Smelter (30/min) + OVF: Sink (takes remaining 20/min!)
    const graph: FactoryGraph = {
      nodes: [
        { id: 'src', kind: 'source', position: { x: 0, y: 0 }, itemId: ironOre.id, ratePerMin: 50 },
        { id: 'ps', kind: 'priority_splitter', position: { x: 160, y: 0 }, itemId: ironOre.id },
        {
          id: 'sm1',
          kind: 'machine',
          position: { x: 340, y: -60 },
          recipeId: smelterRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        { id: 'ovf', kind: 'sink', position: { x: 340, y: 80 }, itemId: ironOre.id, sinkMode: 'storage' },
      ],
      edges: [
        { id: 'e_in', source: 'src', target: 'ps', itemId: ironOre.id },
        {
          id: 'e_pri',
          source: 'ps',
          sourceHandle: 'out-priority',
          target: 'sm1',
          itemId: ironOre.id,
          priority: 'primary',
        },
        {
          id: 'e_ovf',
          source: 'ps',
          sourceHandle: 'out-overflow',
          target: 'ovf',
          itemId: ironOre.id,
          priority: 'secondary',
        },
      ],
    };

    const res = await solveFactoryGraph(graph, vanilla);
    expect(res.edges['e_pri'].flowPerMin).toBeCloseTo(30, 5);
    expect(res.edges['e_ovf'].flowPerMin).toBeCloseTo(20, 5);
    expect(res.nodes['sm1'].utilization).toBeCloseTo(1.0, 5);
  });

  it('2. Power Shards & Alien Power Augmenter (+500 MW + 10%/30% grid boost)', async () => {
    expect(powerShardsPerMachine(1.0)).toBe(0);
    expect(powerShardsPerMachine(1.25)).toBe(1);
    expect(powerShardsPerMachine(1.8)).toBe(2);
    expect(powerShardsPerMachine(2.5)).toBe(3);

    const ironOre = findItem('Iron Ore');
    const smelterRec = findRecipe('Iron Ingot');
    const coalGen = findRecipe('Coal Power Generation');
    const coal = findItem('Coal');
    const water = findItem('Water');
    const passiveAug = findRecipe('Alien Power Augmenter (Unfueled +10% Grid)');

    const graph: FactoryGraph = {
      nodes: [
        { id: 'src_ore', kind: 'source', position: { x: 0, y: 0 }, itemId: ironOre.id, ratePerMin: 200 },
        {
          id: 'sm_oc',
          kind: 'machine',
          position: { x: 200, y: 0 },
          recipeId: smelterRec.id,
          machineCount: 2, // 2 machines @ 250% -> 3 shards * 2 = 6 shards!
          overclock: 2.5,
          somersloops: 0,
        },
        { id: 'src_coal', kind: 'source', position: { x: 0, y: 150 }, itemId: coal.id, ratePerMin: 30 },
        { id: 'src_w', kind: 'source', position: { x: 0, y: 220 }, itemId: water.id, ratePerMin: 90 },
        {
          id: 'cgen',
          kind: 'machine',
          position: { x: 200, y: 180 },
          recipeId: coalGen.id,
          machineCount: 2, // 150 MW
          overclock: 1,
          somersloops: 0,
        },
        {
          id: 'aug',
          kind: 'machine',
          position: { x: 200, y: 300 },
          recipeId: passiveAug.id,
          machineCount: 1, // +500 MW & +10% grid boost -> (150 + 500) * 1.10 = 715 MW!
          overclock: 1,
          somersloops: 0,
        },
      ],
      edges: [
        { id: 'e_o', source: 'src_ore', target: 'sm_oc', itemId: ironOre.id },
        { id: 'e_c', source: 'src_coal', target: 'cgen', itemId: coal.id },
        { id: 'e_w', source: 'src_w', target: 'cgen', itemId: water.id },
      ],
    };

    const res = await solveFactoryGraph(graph, vanilla);
    expect(res.power.totalPowerShards).toBe(6);
    expect(res.power.generatedMW).toBeCloseTo(650, 4);
    expect(res.power.powerBoostPercent).toBeCloseTo(10, 4);
    expect(res.power.boostedGeneratedMW).toBeCloseTo(715, 4);
    expect(res.machineSummary.length).toBeGreaterThanOrEqual(3);
  });

  it('3. Edge Valve Rate Limit, Auto-Scale Machines, Factory I/O, Missing Inputs, and NoteNodes', async () => {
    const ironOre = findItem('Iron Ore');
    const ironIngot = findItem('Iron Ingot');
    const smelterRec = findRecipe('Iron Ingot'); // 30/min ore -> 30/min ingot

    // 120/min source -> Valve capped at 90/min -> Auto-Scale Smelter -> scales to 3.0x machines!
    // Plus a disconnected fixed Smelter -> flagged in factoryIO.missingInputs!
    // Plus a NoteNode -> safely ignored by solver!
    const graph: FactoryGraph = {
      nodes: [
        { id: 'src', kind: 'source', position: { x: 0, y: 0 }, itemId: ironOre.id, ratePerMin: 120 },
        {
          id: 'auto_sm',
          kind: 'machine',
          position: { x: 240, y: 0 },
          recipeId: smelterRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
          autoScale: true,
        },
        { id: 'out_sink', kind: 'sink', position: { x: 480, y: 0 }, itemId: ironIngot.id, sinkMode: 'storage' },
        {
          id: 'starved_sm',
          kind: 'machine',
          position: { x: 240, y: 200 },
          recipeId: smelterRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        { id: 'note1', kind: 'note', position: { x: 0, y: 240 }, title: 'Iron Line', text: '90/min capped' },
      ],
      edges: [
        { id: 'e_valved', source: 'src', target: 'auto_sm', itemId: ironOre.id, rateLimitPerMin: 90 },
        { id: 'e_out', source: 'auto_sm', target: 'out_sink', itemId: ironIngot.id },
      ],
    };

    const res = await solveFactoryGraph(graph, vanilla);
    expect(res.edges['e_valved'].flowPerMin).toBeCloseTo(90, 5);
    expect(res.edges['e_out'].flowPerMin).toBeCloseTo(90, 5);
    expect(res.nodes['auto_sm'].computedMachineCount).toBeCloseTo(3, 4);
    expect(res.nodes['note1']).toBeUndefined();

    // Factory I/O summary
    expect(res.factoryIO.inputs.find((i) => i.itemId === ironOre.id)?.ratePerMin).toBeCloseTo(90, 4);
    expect(res.factoryIO.outputs.find((o) => o.itemId === ironIngot.id)?.ratePerMin).toBeCloseTo(90, 4);
    const missingOre = res.factoryIO.missingInputs.find((m) => m.itemId === ironOre.id);
    expect(missingOre).toBeDefined();
    expect(missingOre!.missingPerMin).toBeCloseTo(30, 4);
    expect(missingOre!.nodeIds).toContain('starved_sm');
  });

  it('4. Round Up & Underclock, Auto-Arrange Layout, and Copy/Paste/Duplicate', () => {
    const rounded = roundUpAndUnderclock(2.4, 1.0);
    expect(rounded.machineCount).toBe(3);
    expect(rounded.overclock).toBeCloseTo(0.8, 6);

    const ironOre = findItem('Iron Ore');
    const smelterRec = findRecipe('Iron Ingot');
    const initialGraph: FactoryGraph = {
      nodes: [
        { id: 's1', kind: 'source', position: { x: 500, y: 500 }, itemId: ironOre.id, ratePerMin: 30 },
        { id: 'm1', kind: 'machine', position: { x: 0, y: 0 }, recipeId: smelterRec.id, machineCount: 1, overclock: 1, somersloops: 0 },
      ],
      edges: [{ id: 'e1', source: 's1', target: 'm1', itemId: ironOre.id }],
    };

    const laidOut = autoLayoutGraph(initialGraph);
    const laidSrc = laidOut.nodes.find((n) => n.id === 's1')!;
    const laidMach = laidOut.nodes.find((n) => n.id === 'm1')!;
    // LR layout puts source to the left of machine
    expect(laidSrc.position.x).toBeLessThan(laidMach.position.x);

    // Duplicate multi-selection preserves internal edge!
    useFactoryStore.setState({
      profile: vanilla,
      profileId: 'vanilla',
      activeSubGraphPath: [],
      graph: initialGraph,
      selectedNodeIds: ['s1', 'm1'],
      selectedNodeId: null,
    });
    useFactoryStore.getState().duplicateSelection();
    const afterDup = useFactoryStore.getState().graph;
    expect(afterDup.nodes.length).toBe(4);
    expect(afterDup.edges.length).toBe(2);
  });

  it('5. SF+ Conveyor Rate Splitter enforces exact L/C/R per-output rate limits + overflow and tracks BOM/Storage power', async () => {
    const sfPlus = JSON.parse(
      fs.readFileSync(path.join(PUBLIC_DIR, 'profiles/sf_plus/profile.json'), 'utf-8')
    ) as ModProfile;

    const rateSplitterMach = Object.values(sfPlus.machines).find(
      (m) => m.name === 'Conveyor Rate Splitter'
    );
    const faxitNexus = Object.values(sfPlus.machines).find(
      (m) => m.name === 'FaxIT Storage Nexus'
    );
    expect(rateSplitterMach?.logisticsRole).toBe('rate_splitter');
    expect(faxitNexus?.logisticsRole).toBe('sink_storage');
    expect(sfPlus.logistics.pipes.some((p) => p.ratePerMin === 1200)).toBe(true);

    const starterOre = Object.values(sfPlus.items).find((i) => i.name === 'Siterite Ore')!;

    // 100/min -> Conveyor Rate Splitter [L: 15, C: 30, R: null (overflow)] -> exact 15 / 30 / 55!
    const graph: FactoryGraph = {
      nodes: [
        { id: 'src', kind: 'source', position: { x: 0, y: 0 }, itemId: starterOre.id, ratePerMin: 100 },
        {
          id: 'rs',
          kind: 'rate_splitter',
          position: { x: 160, y: 0 },
          itemId: starterOre.id,
          machineId: rateSplitterMach!.id,
          outputLimits: [15, 30, null],
        },
        { id: 'sL', kind: 'sink', position: { x: 360, y: -80 }, itemId: starterOre.id, sinkMode: 'storage' },
        { id: 'sC', kind: 'sink', position: { x: 360, y: 0 }, itemId: starterOre.id, sinkMode: 'storage' },
        {
          id: 'sR',
          kind: 'sink',
          position: { x: 360, y: 80 },
          itemId: starterOre.id,
          sinkMode: 'storage',
          machineId: faxitNexus!.id,
        },
      ],
      edges: [
        { id: 'e_in', source: 'src', target: 'rs', itemId: starterOre.id },
        { id: 'e_L', source: 'rs', sourceHandle: 'out-0', target: 'sL', itemId: starterOre.id },
        { id: 'e_C', source: 'rs', sourceHandle: 'out-1', target: 'sC', itemId: starterOre.id },
        { id: 'e_R', source: 'rs', sourceHandle: 'out-2', target: 'sR', itemId: starterOre.id },
      ],
    };

    const res = await solveFactoryGraph(graph, sfPlus);
    expect(res.edges['e_L'].flowPerMin).toBeCloseTo(15, 5);
    expect(res.edges['e_C'].flowPerMin).toBeCloseTo(30, 5);
    expect(res.edges['e_R'].flowPerMin).toBeCloseTo(55, 5);
    // FaxIT Storage Nexus draws 20 MW and both buildings appear in machineSummary + BOM
    expect(res.power.consumedAvgMW).toBeCloseTo(20, 4);
    expect(res.machineSummary.some((m) => m.machineId === rateSplitterMach!.id)).toBe(true);
    expect(res.machineSummary.some((m) => m.machineId === faxitNexus!.id)).toBe(true);
  });
});
