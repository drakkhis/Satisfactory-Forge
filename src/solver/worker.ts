import type { FactoryGraph } from '../types/graph';
import type { ModProfile } from '../types/profile';
import type { SolverOptions, SolverResult } from '../types/solver';
import { planProductionChain, type WizardPlanRequest, type WizardPlanResult } from '../wizard/planner';
import {
  planPowerSetup,
  type PowerPlanRequest,
  type PowerPlanResult,
} from '../wizard/powerPlanner';
import { solveFactoryGraph } from './engine';

export type SolverWorkerRequest =
  | {
      kind: 'solve';
      requestId: number;
      profileId: string;
      profile?: ModProfile;
      graph: FactoryGraph;
      options?: SolverOptions;
    }
  | {
      kind: 'plan';
      requestId: number;
      profileId: string;
      profile?: ModProfile;
      planRequest: WizardPlanRequest;
    }
  | {
      kind: 'planPower';
      requestId: number;
      profileId: string;
      profile?: ModProfile;
      powerRequest: PowerPlanRequest;
    };

export interface SolverWorkerResponse {
  requestId: number;
  solveResult?: SolverResult;
  planResult?: WizardPlanResult;
  powerResult?: PowerPlanResult;
  error?: string;
}

const cachedProfiles = new Map<string, ModProfile>();

self.onmessage = async (event: MessageEvent<SolverWorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.profile) {
      cachedProfiles.set(msg.profileId, msg.profile);
    }
    const profile = msg.profile ?? cachedProfiles.get(msg.profileId);
    if (!profile) {
      throw new Error(`Profile "${msg.profileId}" not loaded in solver worker.`);
    }

    if (msg.kind === 'plan') {
      const planResult = await planProductionChain(profile, msg.planRequest);
      const response: SolverWorkerResponse = { requestId: msg.requestId, planResult };
      self.postMessage(response);
    } else if (msg.kind === 'planPower') {
      const powerResult = await planPowerSetup(profile, msg.powerRequest);
      const response: SolverWorkerResponse = { requestId: msg.requestId, powerResult };
      self.postMessage(response);
    } else {
      const solveResult = await solveFactoryGraph(msg.graph, profile, msg.options);
      const response: SolverWorkerResponse = { requestId: msg.requestId, solveResult };
      self.postMessage(response);
    }
  } catch (err) {
    const response: SolverWorkerResponse = {
      requestId: msg.requestId,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
