import type { SocietyCandidate } from "@omega/core";
import type { AgentRunner, AgentTaskResult } from "./contract.js";
import { createRemoteA2aSession, type createRemoteA2aTool } from "./remote-a2a-tool.js";

/** Host-owned society member. Its name is its roster id; only name/description reach the planner. */
export interface RemoteA2aMember {
  readonly kind: "remote-a2a";
  readonly name: string;
  readonly description: string;
  readonly a2a: Omit<Parameters<typeof createRemoteA2aTool>[0], "name">;
}

export type SocietyMember = SocietyCandidate | RemoteA2aMember;
export type RemoteA2aMemberOptions = NonNullable<Parameters<typeof createRemoteA2aTool>[1]> & {
  /** Absolute society deadline, shared across this runner's turns. */
  readonly deadlineAtMs?: number;
  /** Whole-turn clock, including discovery, all polls and waits; defaults to the A2A operation timeout or 10 s. */
  readonly maxWallClockMs?: number;
};

/** The wait between GetTask polls of a working remote task. */
const POLL_WAIT_MS = 250;

/**
 * One remote member for ONE society run. Retain it for that run's turns, never across society runs.
 * Reuses the tool's v1 session, validation, held-value masking and fixed errors; never retries a send.
 */
export function createRemoteA2aMemberRunner(member: RemoteA2aMember, options: RemoteA2aMemberOptions = {}): AgentRunner {
  const maxWallClockMs = options.maxWallClockMs ?? member.a2a.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(maxWallClockMs) || maxWallClockMs < 1 || maxWallClockMs > 2_147_483_647 ||
    (options.deadlineAtMs !== undefined && !Number.isFinite(options.deadlineAtMs))) {
    throw new RangeError("Remote A2A member requires a finite deadline and a positive whole-millisecond clock up to 2147483647.");
  }
  const session = createRemoteA2aSession({ ...member.a2a, name: member.name }, options);
  const agent = { id: member.name, name: member.name, instructions: member.description, model: "remote-a2a" };
  return async (task) => {
    const startedAtMs = Date.now();
    const deadlineAtMs = Math.min(startedAtMs + maxWallClockMs, options.deadlineAtMs ?? Infinity);
    const controller = new AbortController();
    const abort = (): void => controller.abort(); // Never propagate caller/remote error text.
    const remaining = deadlineAtMs - startedAtMs;
    let deadlineExpired = remaining <= 0;
    const timer = remaining > 0 ? setTimeout(() => { deadlineExpired = true; abort(); }, remaining) : undefined;
    task.signal?.addEventListener("abort", abort, { once: true });
    if (task.signal?.aborted === true || remaining <= 0) abort();
    let state: string | undefined;
    const finish = (status: AgentTaskResult["status"], output: string, error?: string, asking = false): AgentTaskResult => ({
      taskId: task.taskId, status, output, turns: 0, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [],
      startedAtMs, endedAtMs: Date.now(), ...(error !== undefined ? { error } : {}),
      transcriptRef: { remoteA2a: { status: asking ? "asking" : status, ...(state !== undefined ? { state } : {}) } }
    });
    try {
      controller.signal.throwIfAborted();
      // The session is already scoped to one member in one society run, not to a subtask or its local session id.
      const context = { agent, sessionId: member.name, deadlineAtMs, signal: controller.signal };
      let response = await session({ operation: "send", text: task.goal }, context);
      for (;;) {
        if (Date.now() >= deadlineAtMs) { deadlineExpired = true; abort(); }
        controller.signal.throwIfAborted();
        state = response.state as string; // The shared session validates the state and text before returning.
        if (!["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"].includes(state)) break;
        const left = deadlineAtMs - Date.now();
        await pollWait(controller.signal, Math.min(POLL_WAIT_MS, Math.max(1, left)));
        // A wait cut to the time left ends at the deadline, so no poll follows it, whichever timer fires first.
        if (left <= POLL_WAIT_MS) { deadlineExpired = true; abort(); }
        controller.signal.throwIfAborted();
        response = await session({ operation: "get" }, context);
      }
      if (response.requiresAction === true) {
        // Core's ask_member addresses peers, not the coordinator: return an explicit asking artifact instead.
        return finish("completed", `[Remote A2A: asking; ${state}]\n${response.text as string}`, undefined, true);
      }
      if (response.completed !== true || typeof response.text !== "string" || response.text.length === 0) {
        // Unsuccessful terminal task artifacts/status messages are untrusted error data, never member output.
        return finish("failed", "", "Remote A2A: invalid_agent_response.");
      }
      return finish("completed", response.text);
    } catch (error) {
      if (controller.signal.aborted || Date.now() >= deadlineAtMs) {
        return finish("canceled", "", `Remote A2A: ${deadlineExpired || Date.now() >= deadlineAtMs ? "deadline_exceeded" : "transport_error"}.`);
      }
      // Only the shared session sets kind/code, from its fixed local vocabulary; never forward error.message.
      const kind = error instanceof Error && "kind" in error && typeof error.kind === "string" ? error.kind : "invalid_agent_response";
      const code = error instanceof Error && "code" in error && typeof error.code === "number" && Number.isInteger(error.code) ? error.code : undefined;
      return finish("failed", "", `Remote A2A: ${kind}${code === undefined ? "" : ` (${code})`}.`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      task.signal?.removeEventListener("abort", abort);
    }
  };
}

/** Abortable, paced polling, with no timer/listener left behind once the turn stops. */
function pollWait(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = (): void => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new Error("Remote A2A: transport_error.")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
