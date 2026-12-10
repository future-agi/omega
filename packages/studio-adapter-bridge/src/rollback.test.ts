// LangGraph rollback of a running native bridge run (rsi bridge-rollback), wire seams only: the real bridge runner,
// client and thread store against a scripted omega-bridge/1 transport. A run aborted with Studio's rollback reason
// (name "StudioRunRollback", the name that crosses the worker boundary) asks the process to roll the run back on its
// thread (POST threads/{t}/runs/{r}/cancel?action=rollback&wait=true) BEFORE the run's stream closes, and records
// whether the process confirmed it. Any other abort keeps today's interrupt cancel.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeReplayCheckpointId } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription, type BridgeDescribedEntry } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const LANGGRAPH = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
const LANGGRAPH_REPLAY = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", framework: "langgraph", state: "native", checkpointReplay: "idle-root-sdk-v1" }] }).entries[0]!;
const PLAIN = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", framework: null, state: "replay" }] }).entries[0]!;

function rollbackReason(): Error {
  const reason = new Error("cancelled");
  reason.name = "StudioRunRollback";
  return reason;
}

/**
 * How the scoped cancel answers: a status and body, or no answer at all (the request timed out, or the network
 * failed after it may have landed).
 */
type ScopedAnswer = { status: number; body: unknown } | "timeout" | "network";

/** A run that holds its stream open until a cancel arrives; the scoped cancel answers as the bridge does. */
function harness(entry: BridgeDescribedEntry = LANGGRAPH, scoped: ScopedAnswer = { status: 202, body: { status: "requested" } },
  terminal: "cancelled" | "error" | "graph-error" = "cancelled") {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-rollback-")); roots.push(root);
  const calls: { url: string; at: number; streamOpen: boolean }[] = [];
  let finish: (() => void) | undefined;
  let streamOpen = false;
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const client = new BridgeClient({ port: 1, token: "rollback-test-only" }, async (url, init) => {
    calls.push({ url, at: calls.length, streamOpen });
    if (url.endsWith("/omega-bridge/v1/runs") && init.method === "POST") {
      const encoder = new TextEncoder();
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          streamOpen = true;
          controller.enqueue(encoder.encode('event: update\ndata: {"node":"step","data":{}}\n\n'));
          // Mapped only for an entry that describes checkpointReplay (and so is asked for checkpoint identity).
          controller.enqueue(encoder.encode('event: checkpoint\ndata: {"checkpointId":"native-ckpt-1","next":["step"]}\n\n'));
          finish = () => {
            if (!streamOpen) return;
            controller.enqueue(encoder.encode(terminal === "cancelled" ? "event: cancelled\ndata: {}\n\n"
              : terminal === "graph-error" ? 'event: error\ndata: {"message":"Graph raised while stopping","code":"adapter_error"}\n\n'
              : 'event: error\ndata: {"message":"Checkpoint settlement failed","code":"checkpoint_rollback_failed"}\n\n'));
            streamOpen = false;
            controller.close();
          };
          started();
        },
        cancel() { streamOpen = false; }
      });
      // As fetch does: an aborted request errors its body stream.
      init.signal?.addEventListener("abort", () => {
        if (streamOpen) { streamOpen = false; stream.error(init.signal!.reason); }
      }, { once: true });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes("/cancel")) {
      if (scoped === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (scoped === "network") throw new TypeError("fetch failed");
      // thread_busy: the process asked its run to stop, but the run has not settled (its node ignores cancellation).
      const settles = !(scoped.status === 409 && (scoped.body as { error?: unknown }).error === "thread_busy");
      if (settles) finish?.();
      return Response.json(scoped.body, { status: scoped.status });
    }
    return Response.json({});
  });
  const threads = new BridgeThreadStore(root, entry.id);
  const controller = new AbortController();
  const result = executeBridgeRun({ entry, client, threads, hidden: [], lastLine: () => "" }, bridgeWorkflow(entry), { value: "x" },
    { sessionId: "host-thread", signal: controller.signal });
  return { calls, controller, result, running };
}

it("BR-WIRE-ROLLBACK asks the process to roll back on the run's thread before closing its stream", async () => {
  const h = harness();
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  const scoped = h.calls.find(call => call.url.includes("/cancel"));
  expect(scoped?.url).toMatch(/\/omega-bridge\/v1\/threads\/host-thread\/runs\/[^/]+\/cancel\?action=rollback&wait=true$/);
  // The run's stream was still open when the rollback was asked: closing it first would cancel with interrupt.
  expect(scoped?.streamOpen).toBe(true);
  expect(scoped?.url).toContain(`/runs/${run.id}/cancel`);
  expect(run.status).toBe("failed");
  expect(run.output).toMatchObject({ error: "The run was cancelled.", rolledBack: true });
});

it("BR-WIRE-ROLLBACK-REFUSED records no rollback when the process refuses it", async () => {
  const h = harness(LANGGRAPH, { status: 409, body: { error: "rollback_unsupported" } });
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  expect(run.output).toMatchObject({ error: "The run was cancelled." });
  expect(run.output).not.toHaveProperty("rolledBack");
});

it("BR-WIRE-ROLLBACK-FAILED records the rollback as unknown when the process accepted it but its restore failed", async () => {
  // The process wrote a durable restore intent before the restore failed: it finishes the restore on its next
  // rollback, replay or copy of the thread, or when it restarts. So the run's checkpoints may be gone: unknown.
  const h = harness(LANGGRAPH_REPLAY, { status: 202, body: { status: "requested" } }, "error");
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  expect(run.status).toBe("failed");
  expect(run.output).toMatchObject({ rolledBack: "unknown" });
  expect(run.checkpoints.map(checkpoint => bridgeReplayCheckpointId(checkpoint, "graph", "host-thread")).filter(id => id !== undefined)).toEqual([]);
});

it("BR-WIRE-INTERRUPT keeps an ordinary abort an interrupt cancel, never a thread rollback", async () => {
  const h = harness();
  await h.running;
  h.controller.abort(new Error("stop"));
  const run = await h.result;
  expect(h.calls.some(call => call.url.includes("action=rollback"))).toBe(false);
  expect(run.output).not.toHaveProperty("rolledBack");
});

it("BR-WIRE-NOT-LANGGRAPH never asks a non-LangGraph entry's process for a rollback", async () => {
  const h = harness(PLAIN);
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  expect(h.calls.some(call => call.url.includes("action=rollback"))).toBe(false);
  expect(run.output).not.toHaveProperty("rolledBack");
});

it("BR-WIRE-ROLLBACK-GRAPH-ERROR counts an accepted rollback whose run ended in its own error: the process restored anyway", async () => {
  const h = harness(LANGGRAPH, { status: 202, body: { status: "requested" } }, "graph-error");
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  expect(run.output).toMatchObject({ rolledBack: true });
});

// An answer that does not settle the rollback either way is UNKNOWN: the process may have accepted it (thread_busy
// is the process's own 30 s timeout after it set the rollback flag; a timeout or network error may come after the
// request landed), and it then restores the thread once the run stops. Never report that as "not rolled back".
const UNKNOWN: readonly (readonly [string, ScopedAnswer])[] = [
  ["thread_busy", { status: 409, body: { error: "thread_busy" } }],
  ["timeout", "timeout"],
  ["network error", "network"],
  ["server error", { status: 500, body: { error: "internal" } }],
  ["an unrecognised 409", { status: 409, body: { error: "something_else" } }]
];

it.each(UNKNOWN)("BR-WIRE-ROLLBACK-UNKNOWN (%s) records the rollback as unknown, never as refused", async (_name, scoped) => {
  const h = harness(LANGGRAPH, scoped);
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  expect(h.calls.some(call => call.url.includes("action=rollback"))).toBe(true);
  expect(run.status).toBe("failed");
  expect(run.output).toMatchObject({ error: "The run was cancelled.", rolledBack: "unknown" });
});

// A definite refusal comes before the process restored anything: the run was not rolled back.
const REFUSED: readonly (readonly [string, ScopedAnswer])[] = [
  ["run_not_active", { status: 404, body: { error: "run_not_active" } }],
  ["run_finishing", { status: 409, body: { error: "run_finishing" } }],
  ["rollback_unsupported", { status: 409, body: { error: "rollback_unsupported" } }],
  ["invalid_cancel_request", { status: 400, body: { error: "invalid_cancel_request" } }]
];

it.each(REFUSED)("BR-WIRE-ROLLBACK-REFUSED-DEFINITE (%s) records no rollback", async (_name, scoped) => {
  const h = harness(LANGGRAPH, scoped);
  await h.running;
  h.controller.abort(rollbackReason());
  const run = await h.result;
  expect(run.output).toMatchObject({ error: "The run was cancelled." });
  expect(run.output).not.toHaveProperty("rolledBack");
});

it("BR-WIRE-ROLLBACK-UNKNOWN-NATIVE-CHECKPOINTS keeps no native checkpoint id the process may have deleted", async () => {
  const nativeIds = (run: Awaited<ReturnType<typeof harness>["result"]>) =>
    run.checkpoints.map(checkpoint => bridgeReplayCheckpointId(checkpoint, "graph", "host-thread")).filter(id => id !== undefined);
  // A definite refusal keeps the run's native checkpoints: they are still on the thread.
  const refused = harness(LANGGRAPH_REPLAY, { status: 409, body: { error: "rollback_unsupported" } });
  await refused.running;
  refused.controller.abort(rollbackReason());
  expect(nativeIds(await refused.result)).toEqual(["native-ckpt-1"]);
  // An unknown outcome may have restored the thread to before the run: its native checkpoint ids may be gone, so
  // nothing on the record may offer them for a fork or a replay.
  const unknown = harness(LANGGRAPH_REPLAY, { status: 409, body: { error: "thread_busy" } });
  await unknown.running;
  unknown.controller.abort(rollbackReason());
  const run = await unknown.result;
  expect(run.output).toMatchObject({ rolledBack: "unknown" });
  expect(nativeIds(run)).toEqual([]);
});
