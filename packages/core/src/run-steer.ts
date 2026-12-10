// Steering a running agent turn: a note queued for a run executing in this process lands in the run's next model
// request, at the tool boundary where `onToolResult` messages are folded in. The registry sits on globalThis so two
// copies of @omega/core in one process share it.

/** A steer for a running agent turn: the note the model reads at its next tool boundary, and who sent it. */
export interface RunSteerRequest {
  readonly message: string;
  /** Actor label shown to the model, for example `user:ada`. */
  readonly from?: string;
}

/** What a steer did: delivered into the run's next model request, not delivered because the run finished first, or no such run is running. */
export type RunSteerOutcome =
  | {
      readonly status: "delivered";
      readonly runId: string;
      readonly agentId: string;
      readonly agentName: string;
      /** 1-based model step the steer was folded in before. */
      readonly step: number;
      readonly afterTool?: string;
    }
  | {
      readonly status: "not_delivered";
      readonly runId: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly reason: "finished_first";
    }
  | { readonly status: "not_running"; readonly runId: string };

/** The steer a run folded in or dropped, for the run's trace. */
export interface SettledRunSteer {
  readonly from: string | undefined;
  readonly message: string;
}

/** The runtime's side of one registered run. */
export interface SteerableRunHandle {
  readonly hasPending: () => boolean;
  /** Fold in every queued steer: returns the user messages and resolves each as delivered at `step`. */
  readonly deliver: (step: number, afterTool: string | undefined) => { readonly messages: readonly string[]; readonly steers: readonly SettledRunSteer[] };
  /** Unregister the run and resolve every queued steer as not delivered. */
  readonly settle: () => readonly SettledRunSteer[];
}

interface Pending {
  readonly request: RunSteerRequest;
  readonly resolve: (outcome: RunSteerOutcome) => void;
}

interface Entry {
  readonly runId: string;
  readonly agentId: string;
  readonly agentName: string;
  pending: Pending[];
}

const REGISTRY_KEY = Symbol.for("omega.core.runSteer.v1");

function registry(): Map<string, Entry> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Entry> | undefined>;
  return (holder[REGISTRY_KEY] ??= new Map<string, Entry>());
}

const steerLabel = (request: RunSteerRequest): string => request.from !== undefined && request.from !== "" ? request.from : "the user";

/** Queue a steer for a run executing in this process; resolves when it is folded in at the run's next tool boundary or the run settles first. */
export function steerRun(runId: string, request: RunSteerRequest): Promise<RunSteerOutcome> {
  const entry = registry().get(runId);
  if (entry === undefined) return Promise.resolve({ status: "not_running", runId });
  return new Promise<RunSteerOutcome>((resolve) => { entry.pending.push({ request, resolve }); });
}

/** True while a run with this id is executing in this process and can take a steer. */
export function isRunSteerable(runId: string): boolean {
  return registry().has(runId);
}

/** Register a run at its start; the caller settles it exactly once. */
export function registerSteerableRun(identity: { readonly runId: string; readonly agentId: string; readonly agentName: string }): SteerableRunHandle {
  const entry: Entry = { ...identity, pending: [] };
  registry().set(identity.runId, entry);
  const summary = (list: readonly Pending[]): SettledRunSteer[] => list.map((p) => ({ from: p.request.from, message: p.request.message }));
  return {
    hasPending: () => entry.pending.length > 0,
    deliver: (step, afterTool) => {
      const taken = entry.pending;
      entry.pending = [];
      for (const p of taken) {
        p.resolve({
          status: "delivered", runId: entry.runId, agentId: entry.agentId, agentName: entry.agentName, step,
          ...(afterTool === undefined ? {} : { afterTool })
        });
      }
      return { messages: taken.map((p) => `[steer from ${steerLabel(p.request)}] ${p.request.message}`), steers: summary(taken) };
    },
    settle: () => {
      if (registry().get(entry.runId) === entry) registry().delete(entry.runId);
      const taken = entry.pending;
      entry.pending = [];
      for (const p of taken) {
        p.resolve({ status: "not_delivered", runId: entry.runId, agentId: entry.agentId, agentName: entry.agentName, reason: "finished_first" });
      }
      return summary(taken);
    }
  };
}
