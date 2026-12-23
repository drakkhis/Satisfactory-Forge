import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FactoryGraph, MachineNode, SinkNode, SourceNode } from '../../types/graph';
import type { ModProfile, ModProfileId } from '../../types/profile';
import { solveFactoryGraph } from '../../solver/engine';
import { autoCompleteFactoryScope } from '../autoComplete';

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

function findStandardRecipe(profile: ModProfile, itemName: string) {
  const item = findItem(profile, itemName);
  const rec = Object.values(profile.recipes).find(
    (r) => !r.isAlternate && r.inputs.length > 0 && r.outputs.some((o) => o.itemId === item.id)
  );
  if (!rec) throw new Error(`Standard recipe for "${itemName}" not found`);
  return { item, recipe: rec };
}

describe('Auto Complete Factory Engine', () => {
  it('completes a single unfed Assembler (Reinforced Iron Plate) and solves to 100%', async () => {
    const vanilla = loadProfile('vanilla');
    const { item: rip, recipe: ripRec } = findStandardRecipe(vanilla, 'Reinforced Iron Plate');

    const assembler: MachineNode = {
      id: 'user_rip',
      kind: 'machine',
      position: { x: 800, y: 200 },
      recipeId: ripRec.id,
      machineCount: 2,
      overclock: 1,
      somersloops: 0,
    };

    const res = await autoCompleteFactoryScope(
      vanilla,
      { nodes: [assembler], edges: [] },
      { maxTier: 4, allowAlternates: false }
    );

    expect(res.changed).toBe(true);
    expect(res.addedNodesCount).toBeGreaterThanOrEqual(4);

    // User's original node stays at its exact position!
    const kept = res.graph.nodes.find((n) => n.id === 'user_rip');
    expect(kept?.position).toEqual({ x: 800, y: 200 });

    const solved = await solveFactoryGraph(res.graph, vanilla);
    expect(solved.nodes['user_rip']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_rip']?.outputRates[rip.id]).toBeCloseTo(10, 2);
  });

  it('completes a partially wired factory (existing Plate Constructor -> RIP Assembler) without duplicating Plate', async () => {
    const vanilla = loadProfile('vanilla');
    const { item: plate, recipe: plateRec } = findStandardRecipe(vanilla, 'Iron Plate');
    const { item: rip, recipe: ripRec } = findStandardRecipe(vanilla, 'Reinforced Iron Plate');

    // 1x RIP Assembler needs 30 Plate/min + 60 Screws/min.
    // User already placed 1x Iron Plate Constructor (produces 20/min) wired into the Assembler!
    const partialGraph: FactoryGraph = {
      nodes: [
        {
          id: 'user_plate',
          kind: 'machine',
          position: { x: 400, y: 120 },
          recipeId: plateRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        {
          id: 'user_rip',
          kind: 'machine',
          position: { x: 760, y: 200 },
          recipeId: ripRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
      ],
      edges: [
        {
          id: 'user_e1',
          source: 'user_plate',
          sourceHandle: `out-${plate.id}`,
          target: 'user_rip',
          targetHandle: `in-${plate.id}`,
          itemId: plate.id,
        },
      ],
    };

    const res = await autoCompleteFactoryScope(vanilla, partialGraph, {
      maxTier: 4,
      allowAlternates: false,
    });

    expect(res.changed).toBe(true);

    // Should have inserted a Merger to combine existing 20/min Plate with the supplemental 10/min Plate
    const mergers = res.graph.nodes.filter((n) => n.kind === 'merger');
    expect(mergers.length).toBeGreaterThanOrEqual(1);

    const solved = await solveFactoryGraph(res.graph, vanilla);
    expect(solved.nodes['user_plate']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_rip']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_rip']?.outputRates[rip.id]).toBeCloseTo(5, 2);
  });

  it('wires existing unwired surplus supplier (Smelter -> Constructor) before adding only missing Iron Ore', async () => {
    const vanilla = loadProfile('vanilla');
    const { recipe: ingotRec } = findStandardRecipe(vanilla, 'Iron Ingot');
    const { item: plate, recipe: plateRec } = findStandardRecipe(vanilla, 'Iron Plate');

    const partialGraph: FactoryGraph = {
      nodes: [
        {
          id: 'user_smelter',
          kind: 'machine',
          position: { x: 300, y: 200 },
          recipeId: ingotRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        {
          id: 'user_plate',
          kind: 'machine',
          position: { x: 640, y: 200 },
          recipeId: plateRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
      ],
      edges: [],
    };

    const res = await autoCompleteFactoryScope(vanilla, partialGraph, {
      maxTier: 2,
      allowAlternates: false,
    });

    expect(res.changed).toBe(true);
    expect(res.wiredExistingCount).toBe(1);
    // Should NOT spawn a duplicate Smelter — only 1 SourceNode (Iron Ore, 30/min)!
    const machineNodes = res.graph.nodes.filter((n) => n.kind === 'machine');
    expect(machineNodes.length).toBe(2);
    const sourceNodes = res.graph.nodes.filter((n) => n.kind === 'source') as SourceNode[];
    expect(sourceNodes.length).toBe(1);
    expect(sourceNodes[0].ratePerMin).toBeCloseTo(30, 2);

    const solved = await solveFactoryGraph(res.graph, vanilla);
    expect(solved.nodes['user_smelter']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_plate']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_plate']?.outputRates[plate.id]).toBeCloseTo(20, 2);
  });

  it('reuses an existing unwired SourceNode on the canvas instead of duplicating it', async () => {
    const vanilla = loadProfile('vanilla');
    const ironOre = findItem(vanilla, 'Iron Ore');
    const { item: plate, recipe: plateRec } = findStandardRecipe(vanilla, 'Iron Plate');

    const partialGraph: FactoryGraph = {
      nodes: [
        {
          id: 'user_ore',
          kind: 'source',
          position: { x: 100, y: 200 },
          itemId: ironOre.id,
          ratePerMin: 120,
        },
        {
          id: 'user_plate',
          kind: 'machine',
          position: { x: 700, y: 200 },
          recipeId: plateRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
      ],
      edges: [],
    };

    const res = await autoCompleteFactoryScope(vanilla, partialGraph, {
      maxTier: 2,
      allowAlternates: false,
    });

    expect(res.changed).toBe(true);
    // Should reuse user_ore rather than spawning a second Iron Ore source!
    const sources = res.graph.nodes.filter((n) => n.kind === 'source');
    expect(sources.length).toBe(1);
    expect(sources[0].id).toBe('user_ore');

    const solved = await solveFactoryGraph(res.graph, vanilla);
    expect(solved.nodes['user_plate']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_plate']?.outputRates[plate.id]).toBeCloseTo(20, 2);
  });

  it('attaches Overflow Sink for unconnected byproduct on active multi-output machine (Plastic Refinery)', async () => {
    const vanilla = loadProfile('vanilla');
    const { item: plastic, recipe: plasticRec } = findStandardRecipe(vanilla, 'Plastic');
    const hor = findItem(vanilla, 'Heavy Oil Residue');

    const partialGraph: FactoryGraph = {
      nodes: [
        {
          id: 'user_plastic',
          kind: 'machine',
          position: { x: 500, y: 200 },
          recipeId: plasticRec.id,
          machineCount: 1,
          overclock: 1,
          somersloops: 0,
        },
        {
          id: 'user_sink',
          kind: 'sink',
          position: { x: 860, y: 180 },
          label: 'Plastic Storage',
          itemId: plastic.id,
          sinkMode: 'storage',
        },
      ],
      edges: [
        {
          id: 'user_e1',
          source: 'user_plastic',
          sourceHandle: `out-${plastic.id}`,
          target: 'user_sink',
          targetHandle: 'in-sink',
          itemId: plastic.id,
        },
      ],
    };

    const res = await autoCompleteFactoryScope(vanilla, partialGraph, {
      maxTier: 6,
      allowAlternates: false,
    });

    expect(res.changed).toBe(true);
    expect(res.addedOverflowSinksCount).toBe(1);

    const overflowSinks = res.graph.nodes.filter(
      (n): n is SinkNode => n.kind === 'sink' && Boolean(n.isOverflowSink)
    );
    expect(overflowSinks.some((s) => s.itemId === hor.id)).toBe(true);

    const solved = await solveFactoryGraph(res.graph, vanilla);
    expect(solved.nodes['user_plastic']?.utilization).toBeCloseTo(1, 3);
    expect(solved.nodes['user_plastic']?.outputRates[plastic.id]).toBeCloseTo(20, 2);
  });

  it('completes a standalone Target SinkNode and returns no-op when already complete', async () => {
    const vanilla = loadProfile('vanilla');
    const rotor = findItem(vanilla, 'Rotor');

    const sinkOnly: FactoryGraph = {
      nodes: [
        {
          id: 'user_rotor_sink',
          kind: 'sink',
          position: { x: 900, y: 200 },
          label: 'Rotor Target',
          itemId: rotor.id,
          rateCapPerMin: 8,
          sinkMode: 'storage',
        },
      ],
      edges: [],
    };

    const res1 = await autoCompleteFactoryScope(vanilla, sinkOnly, {
      maxTier: 4,
      allowAlternates: false,
    });
    expect(res1.changed).toBe(true);

    const solved = await solveFactoryGraph(res1.graph, vanilla);
    expect(solved.nodes['user_rotor_sink']?.inputRates[rotor.id]).toBeCloseTo(8, 2);

    // Running Auto Complete a SECOND time on the completed graph should be a clean no-op!
    const res2 = await autoCompleteFactoryScope(vanilla, res1.graph, {
      maxTier: 4,
      allowAlternates: false,
    });
    expect(res2.changed).toBe(false);
    expect(res2.message).toMatch(/already fully supplied/i);
  });

  it('is idempotent with Alternates enabled (ignores 4-decimal machineCount rounding residuals)', async () => {
    const vanilla = loadProfile('vanilla');
    const { recipe: ripRec } = findStandardRecipe(vanilla, 'Reinforced Iron Plate');

    const assembler: MachineNode = {
      id: 'user_rip_alt',
      kind: 'machine',
      position: { x: 800, y: 200 },
      recipeId: ripRec.id,
      machineCount: 1,
      overclock: 1,
      somersloops: 0,
    };

    const res1 = await autoCompleteFactoryScope(
      vanilla,
      { nodes: [assembler], edges: [] },
      { maxTier: 9, allowAlternates: true }
    );
    expect(res1.changed).toBe(true);

    const res2 = await autoCompleteFactoryScope(vanilla, res1.graph, {
      maxTier: 9,
      allowAlternates: true,
    });
    expect(res2.changed).toBe(false);
    expect(res2.message).toMatch(/already fully supplied/i);
  });
});
