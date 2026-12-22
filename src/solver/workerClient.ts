import type { FactoryGraph } from '../types/graph';
import type { ModProfile } from '../types/profile';
import type { SolverOptions, SolverResult } from '../types/solver';
import type { WizardPlanRequest, WizardPlanResult } from '../wizard/planner';
import type { PowerPlanRequest, PowerPlanResult } from '../wizard/powerPlanner';
import type { SolverWorkerRequest, SolverWorkerResponse } from './worker';

class SolverWorkerClient {
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private lastSentProfileById = new Map<string, ModProfile>();
  private pending = new Map<
    number,
    {
      resolve: (res: SolverWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >();

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.lastSentProfileById.clear();
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (event: MessageEvent<SolverWorkerResponse>) => {
        const resp = event.data;
        const entry = this.pending.get(resp.requestId);
        if (!entry) return;
        this.pending.delete(resp.requestId);
        if (resp.error) {
          entry.reject(new Error(resp.error));
        } else {
          entry.resolve(resp);
        }
      };
      this.worker.onerror = (event) => {
        if (this.worker) {
          try {
            this.worker.terminate();
          } catch {
            // ignore
          }
          this.worker = null;
        }
        this.lastSentProfileById.clear();
        const err = new Error(event.message || 'Solver Web Worker error');
        for (const entry of this.pending.values()) {
          entry.reject(err);
        }
        this.pending.clear();
      };
    }
    return this.worker;
  }

  async solve(
    graph: FactoryGraph,
    profile: ModProfile,
    options?: SolverOptions
  ): Promise<SolverResult> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId++;
    const sendProfile = this.lastSentProfileById.get(profile.id) !== profile;
    if (sendProfile) {
      this.lastSentProfileById.set(profile.id, profile);
    }

    const resp = await new Promise<SolverWorkerResponse>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      const msg: SolverWorkerRequest = {
        kind: 'solve',
        requestId,
        profileId: profile.id,
        ...(sendProfile ? { profile } : {}),
        graph,
        options,
      };
      worker.postMessage(msg);
    });
    if (!resp.solveResult) {
      throw new Error('Worker returned empty solveResult');
    }
    return resp.solveResult;
  }

  async plan(
    profile: ModProfile,
    planRequest: WizardPlanRequest
  ): Promise<WizardPlanResult> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId++;
    const sendProfile = this.lastSentProfileById.get(profile.id) !== profile;
    if (sendProfile) {
      this.lastSentProfileById.set(profile.id, profile);
    }

    const resp = await new Promise<SolverWorkerResponse>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      const msg: SolverWorkerRequest = {
        kind: 'plan',
        requestId,
        profileId: profile.id,
        ...(sendProfile ? { profile } : {}),
        planRequest,
      };
      worker.postMessage(msg);
    });
    if (!resp.planResult) {
      throw new Error('Worker returned empty planResult');
    }
    return resp.planResult;
  }

  async planPower(
    profile: ModProfile,
    powerRequest: PowerPlanRequest
  ): Promise<PowerPlanResult> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId++;
    const sendProfile = this.lastSentProfileById.get(profile.id) !== profile;
    if (sendProfile) {
      this.lastSentProfileById.set(profile.id, profile);
    }

    const resp = await new Promise<SolverWorkerResponse>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      const msg: SolverWorkerRequest = {
        kind: 'planPower',
        requestId,
        profileId: profile.id,
        ...(sendProfile ? { profile } : {}),
        powerRequest,
      };
      worker.postMessage(msg);
    });
    if (!resp.powerResult) {
      throw new Error('Worker returned empty powerResult');
    }
    return resp.powerResult;
  }

  dispose() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.lastSentProfileById.clear();
    this.pending.clear();
  }
}

export const solverClient = new SolverWorkerClient();
