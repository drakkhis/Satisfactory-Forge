import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModProfile, ModProfileId, ProfileRecipe } from '../../types/profile';
import type { PriorityMergerNode } from '../../types/graph';
import { planProductionChain } from '../planner';
import { solveFactoryGraph } from '../../solver/engine';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../../public');

function loadProfile(id: ModProfileId): ModProfile {
  return JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DIR, 'profiles', id, 'profile.json'), 'utf-8')
  ) as ModProfile;
}

function buildAllNonPowerProducers(profile: ModProfile): Map<string, ProfileRecipe[]> {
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

function isProfileNaturalRaw(
  profile: ModProfile,
  allProds: Map<string, ProfileRecipe[]>,
  itemId: string
): boolean {
  const item = profile.items[itemId];
  if (!item) return true;
  if (item.isRawResource) return true;
  const prods = allProds.get(itemId) ?? [];
  return (
    prods.length === 0 ||
    prods.every(
      (r) => r.inputs.length === 0 && profile.machines[r.machineId]?.category === 'extraction'
    )
  );
}

function getCraftableItemIds(
  profile: ModProfile,
  allProds: Map<string, ProfileRecipe[]>
): string[] {
  return Object.values(profile.items)
    .filter((it) => {
      if (it.isRawResource) return false;
      const prods = allProds.get(it.id) ?? [];
      return prods.some(
        (r) => r.inputs.length > 0 || profile.machines[r.machineId]?.category !== 'extraction'
      );
    })
    .map((it) => it.id)
    .sort();
}

function getMaxProfileTier(profile: ModProfile): number {
  return Math.max(...Object.values(profile.recipes).map((r) => r.tier || 0));
}

/**
 * Explicitly enumerated known alt-only items per profile/mode.
 * Every failure MUST match this exact list (no silent error swallowing):
 * - Alt-only items have zero non-alternate primary producers in their profile.
 * - SF+ turbofuel / ionized_fuel (+ packaged forms) only have alternate primary producers; their
 *   non-alternate recipes are package/unpackage cycles.
 * - With H5 fixed at ETL (Algal Mass -> Algal Mass Extractor, Toxic Air -> Air Collector,
 *   unused KLib Raw Sludge packagers excluded), ALL 4 profiles have 0 infeasible craftables
 *   when alternates are enabled.
 */
const EXPECTED_INFEASIBLE: Record<
  Exclude<ModProfileId, 'live'>,
  { altsOff: string[]; altsOn: string[] }
> = {
  vanilla: {
    altsOff: ['dissolved_silica', 'portable_miner'],
    altsOn: [],
  },
  sf_plus: {
    altsOff: [
      'compact_biomass',
      'ionized_fuel',
      'packaged_ionized_fuel',
      'packaged_turbofuel',
      'portable_miner',
      'turbofuel',
    ],
    altsOn: [],
  },
  pep: {
    altsOff: ['dissolved_silica', 'portable_miner'],
    altsOn: [],
  },
  fantisfactory: {
    altsOff: ['dissolved_silica', 'hand_dredge_rig'],
    altsOn: [],
  },
};

describe('Full-Catalog Planner -> Solver Roundtrip Regression (C1, C2, H1)', () => {
  const profiles: Array<Exclude<ModProfileId, 'live'>> = [
    'vanilla',
    'sf_plus',
    'pep',
    'fantisfactory',
  ];

  for (const profileId of profiles) {
    for (const allowAlternates of [false, true]) {
      const modeLabel = allowAlternates ? 'allowAlternates=true' : 'allowAlternates=false';
      const expectedErrs = allowAlternates
        ? EXPECTED_INFEASIBLE[profileId].altsOn
        : EXPECTED_INFEASIBLE[profileId].altsOff;

      it(
        `${profileId} (${modeLabel}): 0 conjured non-raws, 0 deadlocks, exact 10/min on all feasible craftables`,
        async () => {
          const profile = loadProfile(profileId);
          const allProds = buildAllNonPowerProducers(profile);
          const maxTier = getMaxProfileTier(profile);
          const craftables = getCraftableItemIds(profile, allProds);

          const conjured: string[] = [];
          const deadlocked: string[] = [];
          const shortfalls: string[] = [];
          const infeasible: string[] = [];
          let cleanCount = 0;

          for (const itemId of craftables) {
            try {
              const plan = await planProductionChain(profile, {
                targetItemId: itemId,
                targetRatePerMin: 10,
                maxTier,
                allowAlternates,
              });

              const badRaws = plan.summary.rawInputs.filter(
                (r) => r.itemId === itemId || !isProfileNaturalRaw(profile, allProds, r.itemId)
              );
              if (badRaws.length > 0) {
                conjured.push(
                  `${itemId} -> [${badRaws.map((r) => `${r.itemId}:${r.ratePerMin}`).join(', ')}]`
                );
              }

              const solved = await solveFactoryGraph(plan.graph, profile);
              const sink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink);
              expect(sink, `${profileId}:${itemId} missing target sink`).toBeDefined();
              const got = solved.nodes[sink!.id]?.inputRates[itemId] ?? 0;

              if (solved.sccs.some((s) => s.hasDeadlock)) {
                deadlocked.push(`${itemId} (got=${got.toFixed(4)})`);
              } else if (solved.status !== 'optimal' || Math.abs(got - 10) > 0.05) {
                shortfalls.push(`${itemId} (status=${solved.status}, got=${got.toFixed(4)})`);
              } else if (badRaws.length === 0) {
                cleanCount++;
              }
            } catch {
              infeasible.push(itemId);
            }
          }

          expect(conjured, `${profileId} (${modeLabel}) conjured non-raw sources`).toEqual([]);
          expect(deadlocked, `${profileId} (${modeLabel}) deadlocked items`).toEqual([]);
          expect(shortfalls, `${profileId} (${modeLabel}) short/suboptimal items`).toEqual([]);
          expect(infeasible.sort(), `${profileId} (${modeLabel}) infeasible set`).toEqual(
            [...expectedErrs].sort()
          );
          expect(cleanCount).toBe(craftables.length - expectedErrs.length);
        },
        120_000
      );
    }
  }
});

describe('Targeted Planner & Solver Edge-Case Regressions (C1, C2, H1)', () => {
  it('C2: byproduct outputs do not poison BFS expansion (Vanilla T9 standard chains build real machines)', async () => {
    const vanilla = loadProfile('vanilla');
    const allProds = buildAllNonPowerProducers(vanilla);
    const items = [
      'superposition_oscillator',
      'ballistic_warp_drive',
      'ficsonium_fuel_rod',
      'rocket_fuel',
      'ionized_fuel',
      'packaged_rocket_fuel',
      'packaged_ionized_fuel',
    ];

    for (const itemId of items) {
      const plan = await planProductionChain(vanilla, {
        targetItemId: itemId,
        targetRatePerMin: 10,
        maxTier: 9,
        allowAlternates: false,
      });

      expect(plan.summary.selectedRecipes.length, `${itemId} must select recipes`).toBeGreaterThan(0);
      for (const raw of plan.summary.rawInputs) {
        expect(raw.itemId).not.toBe(itemId);
        expect(
          isProfileNaturalRaw(vanilla, allProds, raw.itemId),
          `${itemId} conjured non-raw ${raw.itemId}`
        ).toBe(true);
      }

      const solved = await solveFactoryGraph(plan.graph, vanilla);
      expect(solved.status).toBe('optimal');
      expect(solved.sccs.some((s) => s.hasDeadlock)).toBe(false);
      const sink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;
      expect(solved.nodes[sink.id].inputRates[itemId]).toBeCloseTo(10, 2);
    }
  });

  it('C2/H5: MAM late-game targets and tier-locked chains fail explicitly with propagated tiers (no raw conjuring)', async () => {
    const vanilla = loadProfile('vanilla');
    const expectedMinTiers: Array<[string, number]> = [
      ['alien_power_matrix', 9],
      ['radio_control_unit', 7],
      ['high_speed_connector', 5],
      ['rocket_fuel', 8],
    ];
    for (const [itemId, expectedTier] of expectedMinTiers) {
      await expect(
        planProductionChain(vanilla, {
          targetItemId: itemId,
          targetRatePerMin: 10,
          maxTier: 3,
          allowAlternates: false,
        })
      ).rejects.toThrow(new RegExp(`Tier ${expectedTier}`, 'i'));
    }

    // C4: 0-input powered production machines (Converter -> Excited Photonic Matter) are built
    // as real powered MachineNodes rather than 0-MW raw SourceNodes.
    const epmPlan = await planProductionChain(vanilla, {
      targetItemId: 'excited_photonic_matter',
      targetRatePerMin: 200,
      maxTier: 9,
      allowAlternates: false,
    });
    expect(epmPlan.summary.selectedRecipes.some((r) => r.recipeId === 'recipe_quantumenergy_c')).toBe(
      true
    );
    expect(epmPlan.summary.rawInputs).toEqual([]);
    const epmSolved = await solveFactoryGraph(epmPlan.graph, vanilla);
    expect(epmSolved.power.consumedAvgMW).toBeGreaterThan(0);
  });

  it('C1: cyclic multi-machine merges emit PriorityMergerNode with cyclic feed on in-priority', async () => {
    const cases: Array<{
      profileId: Exclude<ModProfileId, 'live'>;
      itemId: string;
      allowAlternates: boolean;
      loopItemId: string;
    }> = [
      { profileId: 'vanilla', itemId: 'concrete', allowAlternates: true, loopItemId: 'rubber' },
      {
        profileId: 'vanilla',
        itemId: 'uranium_fuel_rod',
        allowAlternates: false,
        loopItemId: 'sulfuric_acid',
      },
      { profileId: 'sf_plus', itemId: 'motor', allowAlternates: false, loopItemId: 'steam' },
      { profileId: 'pep', itemId: 'computer', allowAlternates: true, loopItemId: 'rubber' },
    ];

    for (const tc of cases) {
      const profile = loadProfile(tc.profileId);
      const plan = await planProductionChain(profile, {
        targetItemId: tc.itemId,
        targetRatePerMin: 10,
        maxTier: getMaxProfileTier(profile),
        allowAlternates: tc.allowAlternates,
      });

      const loopPm = plan.graph.nodes.find(
        (n): n is PriorityMergerNode => n.kind === 'priority_merger' && n.itemId === tc.loopItemId
      );
      expect(
        loopPm,
        `${tc.profileId}:${tc.itemId} must wire cyclic "${tc.loopItemId}" via PriorityMergerNode`
      ).toBeDefined();

      const solved = await solveFactoryGraph(plan.graph, profile);
      expect(solved.status).toBe('optimal');
      expect(solved.sccs.some((s) => s.hasDeadlock)).toBe(false);
      const sink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;
      expect(solved.nodes[sink.id].inputRates[tc.itemId]).toBeCloseTo(10, 2);
    }
  });

  it('H1: rejects <= 0 / non-finite target rates and preserves micro-scale machines (< 1e-4)', async () => {
    const vanilla = loadProfile('vanilla');
    const ff = loadProfile('fantisfactory');

    for (const badRate of [0, -5, Number.NaN]) {
      await expect(
        planProductionChain(vanilla, {
          targetItemId: 'iron_plate',
          targetRatePerMin: badRate,
          maxTier: 4,
          allowAlternates: false,
        })
      ).rejects.toThrow(/greater than 0/i);
    }

    // 0.01/min Petroleum Coke needs 8.333e-5 refineries (< 1e-4 old truncation cutoff)
    const cokePlan = await planProductionChain(vanilla, {
      targetItemId: 'petroleum_coke',
      targetRatePerMin: 0.01,
      maxTier: 9,
      allowAlternates: false,
    });
    const cokeSolved = await solveFactoryGraph(cokePlan.graph, vanilla);
    const cokeSink = cokePlan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;
    expect(cokeSolved.status).toBe('optimal');
    expect(cokeSolved.nodes[cokeSink.id].inputRates['petroleum_coke']).toBeCloseTo(0.01, 5);

    // Micro-scale FantisFactory Wrought Iron Plate retains sub-1e-4 sub-chain without phantom idle nodes
    const ffPlan = await planProductionChain(ff, {
      targetItemId: 'wrought_iron_plate',
      targetRatePerMin: 0.01,
      maxTier: 9,
      allowAlternates: true,
    });
    const ffSolved = await solveFactoryGraph(ffPlan.graph, ff);
    const ffSink = ffPlan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;
    expect(ffSolved.status).toBe('optimal');
    expect(ffSolved.nodes[ffSink.id].inputRates['wrought_iron_plate']).toBeCloseTo(0.01, 5);
    const machineNodes = ffPlan.graph.nodes.filter((n) => n.kind === 'machine');
    expect(machineNodes.every((m) => (ffSolved.nodes[m.id]?.utilization ?? 0) > 0.99)).toBe(true);
  });

  it('noUnderclocking preserves whole machines, 0 deadlocks on loops, and exact multi-target balance', async () => {
    const vanilla = loadProfile('vanilla');
    const sf = loadProfile('sf_plus');
    const noUnder = { noUnderclocking: true, noOverclocking: false, noSomersloops: false };

    for (const [profile, itemId, allowAlternates] of [
      [vanilla, 'concrete', true],
      [vanilla, 'uranium_fuel_rod', false],
      [sf, 'motor', false],
    ] as const) {
      const plan = await planProductionChain(profile, {
        targetItemId: itemId,
        targetRatePerMin: 10,
        maxTier: getMaxProfileTier(profile),
        allowAlternates,
        constraints: noUnder,
      });
      const machines = plan.graph.nodes.filter((n) => n.kind === 'machine');
      expect(machines.every((m) => Number.isInteger(m.machineCount) && m.machineCount >= 1)).toBe(
        true
      );
      const solved = await solveFactoryGraph(plan.graph, profile, { constraints: noUnder });
      expect(solved.status).toBe('optimal');
      expect(solved.sccs.some((s) => s.hasDeadlock)).toBe(false);
      const sink = plan.graph.nodes.find((n) => n.kind === 'sink' && !n.isOverflowSink)!;
      expect(solved.nodes[sink.id].inputRates[itemId]).toBeCloseTo(10, 2);
    }

    // Multi-target noUnderclocking must not let rounded-up downstream machines starve another target
    const multiPlan = await planProductionChain(vanilla, {
      targetItemId: 'iron_plate',
      targetRatePerMin: 30,
      targetOutputs: [
        { itemId: 'iron_plate', ratePerMin: 30 },
        { itemId: 'reinforced_iron_plate', ratePerMin: 7 },
      ],
      maxTier: 4,
      allowAlternates: false,
      constraints: noUnder,
    });
    const multiSolved = await solveFactoryGraph(multiPlan.graph, vanilla, { constraints: noUnder });
    expect(multiSolved.status).toBe('optimal');
    for (const [id, expected] of [
      ['iron_plate', 30],
      ['reinforced_iron_plate', 7],
    ] as const) {
      const sink = multiPlan.graph.nodes.find(
        (n) => n.kind === 'sink' && !n.isOverflowSink && n.itemId === id
      )!;
      expect(multiSolved.nodes[sink.id].inputRates[id]).toBeCloseTo(expected, 2);
    }
  });
});
