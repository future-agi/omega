// `GET /health`: whether the server takes work (`ok`, 200), is still starting its worker (`starting`,
// 503), is shutting down (`draining`, 503) or cannot run any project entry (`unavailable`, 503), plus
// the deployment stamp. Failed entries carry IDs and diagnostic codes, never module exception text.
// When the deployment gave a run events address, it also says whether run events are sent (`run_events`).
// To a request with a valid serve token, it also reports one count of unfinished runs (`activity.inFlight`) and,
// for each runnable entry, which step of core's precedence supplies its tool journal (`tool_journal`), never a value.

import type { StudioProject } from "@omega/studio";
import type { StudioEntryLoadError, StudioWorkerInfo } from "@omega/studio-protocol";
import type { ServeRunEventsState } from "./run-events/config.js";

export type ServeHealthStatus = "ok" | "starting" | "draining" | "unavailable";

export interface ServeHealthBody {
  /** Added by the agent server; excludes the operator identity. */
  readonly stopped?: { readonly at: string; readonly reason?: string } | null;
  readonly status: ServeHealthStatus;
  /** The worker running the project's code: starting, ready, reloading, failed or stopped. */
  readonly worker: StudioWorkerInfo["state"];
  /** OMEGA_DEPLOY_NAME and OMEGA_DEPLOY_REVISION, when a deploy set them. */
  readonly deployment: { readonly name: string; readonly revision: number } | null;
  /** Failed entries, even when another entry keeps the project ready; omitted when there are none. */
  /** `langgraph_json_refused`: no entry can run because a root langgraph.json was skipped; `no_agents`: folder has 0 agents. */
  readonly ok?: boolean;
  readonly reason?: "langgraph_json_refused" | "no_agents";
  readonly agents?: number;
  readonly hint?: string;
  readonly detail?: string;
  readonly entryDiagnostics?: ReadonlyArray<{ readonly id: string; readonly code: StudioEntryLoadError["code"] }>;
  /** Whether run events are sent (`on`) or why not (run-events/config.ts); only when the deployment gave an events address. */
  readonly run_events?: ServeRunEventsState;
  /**
   * One count for hosts that sleep an idle replica (scale to zero), only for a request with a valid serve token;
   * the anonymous body leaves it out. It carries no run id, name, entry, value or time.
   */
  readonly activity?: {
    /**
     * Runs this server is starting, executing or saving, plus runs it accepted that still wait: a whole number from 0,
     * the figure a managed drain waits on. The server reads it from memory with no run-store read; a waiting run that
     * another server cancelled counts until the next queue tick. A host can stop the replica when it is 0.
     */
    readonly inFlight: number;
  };
  /**
   * Only for a request with a valid serve token. `required`: whether a tool node or an agent's tool call with no journal is
   * refused (a deployment). `entries`: each runnable entry's journal source. No path, store name or run id.
   */
  readonly tool_journal?: {
    readonly required: boolean;
    readonly entries: ReadonlyArray<{ readonly id: string; readonly source: ServeToolJournalSource }>;
  };
}

/** Which step of core's precedence supplies an entry's tool journal. */
export type ServeToolJournalSource = "explicit" | "default" | "run-store" | "none";

/** The runs behind {@link ServeHealthBody.activity}: starting, executing or saving now, and accepted but still waiting. */
export interface ServeActivityCounts {
  readonly running: number;
  readonly queued: number;
}

export interface ServeDeploymentStamp {
  readonly name: string;
  readonly revision: number;
}

/** The deployment a deploy stamped into this process's environment, or null. */
export function deploymentStamp(env: NodeJS.ProcessEnv = process.env): ServeDeploymentStamp | null {
  const name = env.OMEGA_DEPLOY_NAME?.trim();
  const revision = Number(env.OMEGA_DEPLOY_REVISION);
  if (name === undefined || name === "" || !Number.isSafeInteger(revision) || revision < 1) return null;
  return { name, revision };
}

export function serveHealth(
  worker: StudioWorkerInfo["state"], draining: boolean, deployment: ServeDeploymentStamp | null,
  project?: Pick<StudioProject, "entries" | "skippedConfigs">, runEvents?: ServeRunEventsState, activity?: ServeActivityCounts,
  toolJournal?: { readonly required: boolean }
): { readonly status: number; readonly body: ServeHealthBody } {
  // Keep the exported helper's existing worker-only callers compatible; production always supplies
  // its current project. Use the same runnable criterion as Studio's default entry and run executor.
  const runnable = project === undefined || project.entries.some((entry) => entry.body?.fixture !== undefined);
  const entryDiagnostics = project?.entries.flatMap((entry) => entry.loadError === undefined ? [] : [{ id: entry.id, code: entry.loadError.code }]) ?? [];
  const status: ServeHealthStatus = draining ? "draining"
    : worker === "ready" && runnable ? "ok"
    : worker === "starting" || worker === "reloading" ? "starting"
    : "unavailable";
  // Only fixed text (the refusal wording and its fix hint), so the open endpoint never carries a path, value or file content.
  const skipped = status === "unavailable" && !runnable ? project?.skippedConfigs?.[0] : undefined;
  const noAgents = status === "unavailable" && !runnable && skipped === undefined && project !== undefined && project.entries.length === 0;
  const events = runEvents === undefined || runEvents === "off" ? {} : { run_events: runEvents };
  // Counts that are not whole numbers of runs are left out rather than reported.
  const inFlight = activity === undefined ? undefined : activity.running + activity.queued;
  const counted = activity !== undefined && inFlight !== undefined && Number.isSafeInteger(activity.running) && activity.running >= 0
    && Number.isSafeInteger(activity.queued) && activity.queued >= 0 && Number.isSafeInteger(inFlight);
  return {
    status: status === "ok" ? 200 : 503,
    body: {
      status, worker, deployment,
      ...(skipped === undefined ? {} : { reason: "langgraph_json_refused" as const, detail: `${skipped.reason} Fix: ${skipped.fix}` }),
      ...(noAgents ? { ok: false, reason: "no_agents" as const, agents: 0, hint: "Run omega init <dir> to add an agent" } : {}),
      ...(entryDiagnostics.length === 0 ? {} : { entryDiagnostics }), ...events,
      ...(counted ? { activity: { inFlight } } : {}),
      ...(toolJournal === undefined ? {} : {
        tool_journal: {
          required: toolJournal.required,
          entries: project?.entries.flatMap((entry) => entry.toolJournal === undefined ? [] : [{ id: entry.id, source: entry.toolJournal }]) ?? []
        }
      })
    }
  };
}

/**
 * The counts behind `activity`, read from memory: the larger of the worker's attempts and Studio's tracked attempts
 * (a run starting or saving its result is tracked before and after the worker holds it), plus the waiting runs. A read
 * that throws gives undefined, so `/health` omits `activity` and keeps its status; the error text is not reported.
 */
export function readServeActivity(
  worker: { readonly inFlight: number }, studio: { readonly trackedRunCount: number; readonly waitingRunCount: number }
): ServeActivityCounts | undefined {
  try {
    return { running: Math.max(worker.inFlight, studio.trackedRunCount), queued: studio.waitingRunCount };
  } catch {
    return undefined;
  }
}
