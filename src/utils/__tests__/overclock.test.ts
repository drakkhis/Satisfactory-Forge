import { describe, expect, it } from 'vitest';
import type { MachineNode } from '../../types/graph';
import type { ProfileMachine, ProfileRecipe } from '../../types/profile';
import {
  computeMachinesAt100ForTargetOutput,
  computeOverclockForTargetOutput,
} from '../overclock';

const ctorMachine: ProfileMachine = {
  id: 'constructor',
  name: 'Constructor',
  category: 'production',
  powerMW: 4,
  somersloopSlots: 1,
  buildCost: [],
  icon: '',
};

const ironPlateRecipe: ProfileRecipe = {
  id: 'recipe_iron_plate',
  name: 'Iron Plate',
  machineId: 'constructor',
  durationSec: 6, // 20/min base output
  isAlternate: false,
  tier: 0,
  inputs: [{ itemId: 'iron_ingot', amount: 3 }],
  outputs: [{ itemId: 'iron_plate', amount: 2 }],
};

describe('Target Output Rate -> Overclock Calculator', () => {
  const baseNode: MachineNode = {
    id: 'm1',
    kind: 'machine',
    position: { x: 0, y: 0 },
    recipeId: ironPlateRecipe.id,
    machineCount: 1,
    overclock: 1.0,
    somersloops: 0,
  };

  it('computes exact overclock within 1%–250% for a desired output rate', () => {
    // 45/min on a 20/min Constructor -> 225% overclock (2.25)
    const res = computeOverclockForTargetOutput(
      baseNode,
      ironPlateRecipe,
      ctorMachine,
      'iron_plate',
      45
    );
    expect(res.machineCount).toBe(1);
    expect(res.overclock).toBeCloseTo(2.25, 6);

    // 33.3333/min on a 20/min Constructor -> 166.6665% overclock (preserves fractional precision!)
    const frac = computeOverclockForTargetOutput(
      baseNode,
      ironPlateRecipe,
      ctorMachine,
      'iron_plate',
      100 / 3
    );
    expect(frac.machineCount).toBe(1);
    expect(frac.overclock * 20).toBeCloseTo(100 / 3, 4);
  });

  it('accounts for Somersloop 2x output multiplier when computing overclock', () => {
    const slooped: MachineNode = { ...baseNode, somersloops: 1 }; // 40/min at 100%
    const res = computeOverclockForTargetOutput(
      slooped,
      ironPlateRecipe,
      ctorMachine,
      'iron_plate',
      60
    );
    expect(res.machineCount).toBe(1);
    expect(res.overclock).toBeCloseTo(1.5, 6); // 40 * 1.5 = 60/min
  });

  it('auto-scales machineCount and balances overclock when target exceeds 250%', () => {
    // 90/min exceeds 1 Constructor @ 250% (50/min) -> scales to 2 Constructors @ 225% (45/min each = 90/min)
    const res = computeOverclockForTargetOutput(
      baseNode,
      ironPlateRecipe,
      ctorMachine,
      'iron_plate',
      90
    );
    expect(res.machineCount).toBe(2);
    expect(res.overclock).toBeCloseTo(2.25, 6);
  });

  it('computes exact machine count at 100% clock via Match @ 100%', () => {
    const res = computeMachinesAt100ForTargetOutput(
      baseNode,
      ironPlateRecipe,
      ctorMachine,
      'iron_plate',
      45
    );
    expect(res.overclock).toBe(1.0);
    expect(res.machineCount).toBeCloseTo(2.25, 4);
  });

  it('H2: sums duplicate output itemId entries in getRecipeOutputRatePerMachineAt100', () => {
    const dupRecipe: ProfileRecipe = {
      ...ironPlateRecipe,
      id: 'dup_out_recipe',
      durationSec: 6,
      outputs: [
        { itemId: 'iron_plate', amount: 15 },
        { itemId: 'iron_plate', amount: 15 },
      ],
    };
    // 30 items / 6s * 60 = 300/min at 100%, so 150/min needs 50% clock (0.5), NOT 100%
    const res = computeOverclockForTargetOutput(baseNode, dupRecipe, ctorMachine, 'iron_plate', 150);
    expect(res.machineCount).toBe(1);
    expect(res.overclock).toBeCloseTo(0.5, 6);
  });
});
