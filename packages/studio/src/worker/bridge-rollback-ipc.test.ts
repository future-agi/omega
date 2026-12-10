// A rollback's abort reason crosses the worker boundary (rsi bridge-rollback, lens P2-5). Studio cancels a native
// LangGraph bridge run with StudioRunRollback; when the run executes in a worker, the parent's attempt sends the
// reason's NAME over IPC (attempts.ts), the worker rebuilds an Error with that name (exec.ts), and the bridge run
// matches on the name (studio-adapter-bridge events.ts), so the process is asked for a thread rollback, not an
// interrupt cancel. Here the parent half and the worker half are joined by an in-process channel that carries
// each message as JSON, as the real channel does.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentWorkflowRunOutput } from "@omega/core";
import { BRIDGE_ROLLBACK_REASON, BridgeClient, BridgeThreadStore, bridgeEntryKind, parseDescription } from "@omega/studio-adapter-bridge";
import { StudioRunCancelled, StudioRunRollback } from "../runs/cancel.js";
import type { StudioWorkflowFixture } from "../server.js";
import { StudioRemoteAttempts, type StudioParentIpc } from "./attempts.js";
import { abortWorkerAttempt, executeWorkerAttempt } from "./exec.js";
import type { StudioWorkerAbort, StudioWorkerRunRequest } from "./messages.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const GRAPH = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;

/** A bridge entry whose run holds its stream open until a cancel arrives; records every URL it is sent. */
function bridgeFixture() {
  const calls: string[] = [];
  let finish: (() => void) | undefined;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const client = new BridgeClient({ port: 1, token: "ipc-test-only" }, async (url, init) => {
    calls.push(url);
    if (url.endsWith("/omega-bridge/v1/runs") && init.method === "POST") {
      let open = true;
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(new TextEncoder().encode('event: update\ndata: {"node":"step","data":{}}\n\n'));
          // A cancel ends the run: the process writes its last frame before it answers (202 comes after it).
          finish = () => { if (open) { open = false; controller.enqueue(new TextEncoder().encode("event: cancelled\ndata: {}\n\n")); controller.close(); } };
          started();
        },
        cancel() { open = false; }
      });
      init.signal?.addEventListener("abort", () => { if (open) { open = false; stream.error(init.signal!.reason); } }, { once: true });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    finish?.();
    return Response.json({ status: "requested" }, { status: 202 });
  });
  const root = mkdtempSync(path.join(tmpdir(), "bridge-rollback-ipc-")); roots.push(root);
  const loaded = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: GRAPH, client, threads: new BridgeThreadStore(root, "graph"), hidden: [], lastLine: () => "" });
  return { calls, running, fixture: loaded.fixture as StudioWorkflowFixture };
}

/** The parent's IPC, wired straight to the worker's handlers; every message is copied through JSON. */
function channel(fixtures: ReadonlyMap<string, StudioWorkflowFixture>) {
  const aborts: StudioWorkerAbort[] = [];
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const ipc = {
    handle: () => undefined,
    notify: (name: string, message: unknown) => {
      if (name !== "abort") return;
      const abort = wire(message as StudioWorkerAbort);
      aborts.push(abort);
      abortWorkerAttempt(abort);
    },
    call: async (name: string, request: unknown) => {
      if (name !== "run") throw new Error(`unexpected IPC call ${name}`);
      const run = await executeWorkerAttempt({
        fixtures, sendEvent: async () => ({}), askTool: async () => ({ approved: false, reason: "no approver" })
      }, wire(request as StudioWorkerRunRequest));
      return wire(run);
    }
  } as unknown as StudioParentIpc;
  return { ipc, aborts };
}

async function runInWorker(reason: (runId: string) => Error) {
  const bridge = bridgeFixture();
  const { ipc, aborts } = channel(new Map([["graph", bridge.fixture]]));
  const controller = new AbortController();
  const result: Promise<AgentWorkflowRunOutput> = new StudioRemoteAttempts(() => undefined).run(ipc, 1, {
    entryId: "graph", input: "hold", options: { sessionId: "host-thread", signal: controller.signal }
  } as Parameters<StudioRemoteAttempts["run"]>[2]);
  await bridge.running;
  controller.abort(reason("studio-run"));
  return { run: await result, aborts, calls: bridge.calls };
}

it("BR-IPC-ROLLBACK-REASON: a rollback cancel reaches the bridge run in a worker as a thread rollback", async () => {
  const { run, aborts, calls } = await runInWorker((runId) => new StudioRunRollback(runId));
  // The parent sent the reason's name over the channel, and the worker's run saw it.
  expect(aborts).toHaveLength(1);
  expect(aborts[0]!.reason.name).toBe(BRIDGE_ROLLBACK_REASON);
  expect(calls.some((url) => /\/omega-bridge\/v1\/threads\/host-thread\/runs\/[^/]+\/cancel\?action=rollback&wait=true$/.test(url))).toBe(true);
  expect(run.output).toMatchObject({ error: "The run was cancelled.", rolledBack: true });
});

it("BR-IPC-INTERRUPT-REASON: an ordinary cancel crossing the worker boundary never asks for a rollback", async () => {
  const { run, aborts, calls } = await runInWorker((runId) => new StudioRunCancelled(runId));
  expect(aborts[0]!.reason.name).not.toBe(BRIDGE_ROLLBACK_REASON);
  expect(calls.some((url) => url.includes("action=rollback"))).toBe(false);
  expect(run.output).not.toHaveProperty("rolledBack");
});
