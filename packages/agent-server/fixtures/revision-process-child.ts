// Cloud-only process fixture. IPC coordinates barriers; production code owns admission and recovery.
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { startAgentServer, type AgentServerOptions } from "../src/serve/agent-server.js";
import type { ManagedRevisionOptions, ManagedRevisionServer } from "../src/serve/managed-revision-server.js";
import type { RevisionActivationReceipt } from "../src/serve/revision-control.js";

function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new Error("Invalid fixture text");
  return value;
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid fixture integer");
  return value;
}
function send(message: object): void {
  if (process.connected) process.send?.(message);
}
let store: StudioDevStore | undefined;
let lifecycle: { close(): Promise<unknown> } | undefined;
let receipt: RevisionActivationReceipt | undefined;
let workerStarts = 0;
let writableOpens = 0;
let worker: StudioWorkerHost | undefined;
let closing = false;
let closed = false;
let started = false;
let driver: "managed" | "eager-base" = "eager-base";

// Select a loopback serving port without starting the application listener in prepared mode.
// The wrapper does not expose the serving handle; the reservation is released immediately before boot.
async function servingPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => resolve());
  });
  const address = socket.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

function observeStartup(revision: number): void {
  const open = StudioDevStore.open;
  StudioDevStore.open = async options => {
    // Fixture-only notice recording, with no sender credential or external destination.
    const opened = await open.call(StudioDevStore, { ...options, runEvents: { environment: "preview", revision } });
    writableOpens++;
    store = opened;
    const renew = opened.revisionOwnership.renew.bind(opened.revisionOwnership);
    opened.revisionOwnership.renew = (...args) => {
      const sequence = renew(...args);
      queueMicrotask(() => send({ event: "renewed", sequence }));
      return sequence;
    };
    const append = opened.events.append.bind(opened.events);
    opened.events.append = (...args) => {
      const seq = append(...args);
      const [runId, , event] = args;
      if (own(event, "kind") === "workflow.step.started" && own(event, "nodeId") === "wait") {
        // Send after the enclosing synchronous ownership transaction has committed.
        queueMicrotask(() => send({ event: "running-barrier", runId }));
      }
      return seq;
    };
    const settle = opened.index.settle.bind(opened.index);
    opened.index.settle = (...args) => {
      const result = settle(...args);
      const [runId] = args;
      queueMicrotask(() => {
        void opened.runs.get(runId).then(record => send({ event: "settled", runId,
          coreId: record?.run.id, coreStatus: record?.run.status })).catch(() => send({ event: "fixture-error" }));
      });
      return result;
    };
    return opened;
  };
  // Activation takes its admission CAS on a store opened for admission (no schema setup): the managed runtime renews its
  // lease through that handle, so observe its renewals the same way.
  const admit = StudioDevStore.openForAdmission;
  StudioDevStore.openForAdmission = async options => {
    const opened = await admit.call(StudioDevStore, options);
    writableOpens++;
    const renew = opened.revisionOwnership.renew.bind(opened.revisionOwnership);
    opened.revisionOwnership.renew = (...args) => {
      const sequence = renew(...args);
      queueMicrotask(() => send({ event: "renewed", sequence }));
      return sequence;
    };
    return opened;
  };
  const start = StudioWorkerHost.start;
  StudioWorkerHost.start = async (...args) => {
    workerStarts++;
    worker = await start.apply(StudioWorkerHost, args);
    return worker;
  };
}

async function start(payload: unknown) {
  if (started) throw new Error("Fixture already started");
  started = true;
  const mode = own(payload, "mode");
  if (mode !== "bootstrap" && mode !== "candidate") throw new Error("Invalid fixture mode");
  const revision = integer(own(payload, "revision"));
  const generation = integer(own(payload, "generation"));
  const port = await servingPort();
  const config: AgentServerOptions = {
    projectPath: text(own(payload, "projectPath")), storePath: text(own(payload, "storePath")),
    token: text(own(payload, "bearer")), host: "127.0.0.1", port, graceMs: 30_000,
    env: { OMEGA_DEPLOY_NAME: "revision-process-fixture", OMEGA_DEPLOY_REVISION: String(revision) }
  };
  observeStartup(revision);
  const source = new URL("../src/serve/managed-revision-server.ts", import.meta.url);
  const api = existsSync(fileURLToPath(source))
    ? await import(/* @vite-ignore */ source.href) as { prepareManagedRevisionServer?: (options: ManagedRevisionOptions) => ManagedRevisionServer }
    : undefined;
  const prepare = own(api, "prepareManagedRevisionServer");
  let controlUrl: string | undefined;
  if (typeof prepare === "function") {
    driver = "managed";
    const managed = (prepare as (options: ManagedRevisionOptions) => ManagedRevisionServer)({
      ...config, env: { ...config.env, OMEGA_REVISION_CONTROL_DIGEST: text(own(payload, "controlDigest")) },
      revisionMode: mode, revisionControlPort: 0, revisionAdmissionGeneration: generation,
      onActive: active => { receipt = active; }
    });
    lifecycle = managed;
    const ready = await managed.ready();
    controlUrl = `http://127.0.0.1:${ready.controlPort}`;
  } else {
    // Explicit eager BASE driver, not a fake preparation/activation implementation. Keep the
    // deployment stamp at the admitted revision so old APIs reach recovery/API assertions instead
    // of failing early on a mismatched activeRuntime lookup. No parent-created admission rows.
    lifecycle = await startAgentServer({ ...config,
      env: { OMEGA_DEPLOY_NAME: "revision-process-fixture", OMEGA_DEPLOY_REVISION: "1" },
      ...(mode === "bootstrap" ? { managedRuntime: { expectedAdmissionGeneration: generation } } : {}) });
  }
  return { pid: process.pid, url: `http://127.0.0.1:${port}`, controlUrl, driver, receipt, workerStarts, writableOpens };
}

function currentStore(): StudioDevStore {
  if (store === undefined) throw new Error("No writable fixture store");
  return store;
}
async function command(action: string, payload: unknown): Promise<unknown> {
  if (action === "start") return start(payload);
  if (action === "inspect") return { pid: process.pid, workerStarts, writableOpens, closing, closed, workerPid: worker?.info().pid };
  if (action === "close") {
    if (!closing) {
      closing = true;
      void (async () => {
        await lifecycle?.close();
        closed = true;
        // Flush this final IPC barrier before disconnecting so the parent can await a clean exit.
        process.send?.({ event: "closed" }, () => process.disconnect());
      })().catch(() => send({ event: "fixture-error" }));
    }
    return { closing };
  }
  const db = currentStore();
  if (action === "seed-legacy") {
    const pid = integer(own(payload, "pid"));
    const at = new Date().toISOString();
    const workflow = { id: "legacy-sentinel", name: "Legacy sentinel", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
    const run = { id: "legacy-running", workflowId: workflow.id, executionId: "legacy-running",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736", createdAt: at, startedAt: at, workflow,
      input: { input: "sentinel" }, steps: [], checkpoints: [] };
    const owner = { pid, server: "other-pid-namespace", attempt: "legacy-attempt" };
    db.index.start(run, owner);
    db.events.append(run.id, owner.attempt, { kind: "workflow.started" });
    db.index.queue({ ...run, id: "legacy-queued" });
    db.policies.set({ runId: "legacy-queued", createdAt: at, queuedBy: owner, afterSeconds: 3600 });
    return { seeded: true };
  }
  if (action === "collide-queue") {
    const runId = text(own(payload, "runId")), pid = integer(own(payload, "pid"));
    const policy = db.policies.get(runId);
    if (policy?.queuedBy === undefined) throw new Error("Queue has no owner");
    db.policies.set({ ...policy, queuedBy: { ...policy.queuedBy, pid, server: "other-pid-namespace" } });
    return { changed: true };
  }
  if (action === "revoke-queue-owner") {
    const policy = db.policies.get(text(own(payload, "runId")));
    const runtime = policy?.queuedBy?.runtime;
    if (runtime === undefined) throw new Error("Queue has no runtime");
    const lease = db.sqlite.prepare("SELECT sequence FROM studio_runtime_leases WHERE identity = ?").get(JSON.stringify(runtime));
    db.revisionOwnership.revoke(runtime, Number(lease?.sequence));
    return { revoked: true };
  }
  if (action === "sweep") {
    const { cancelOrphanedQueuedRuns } = await import("../../studio/src/runs/schedule.js");
    // Workspace exports use dist while the by-name recovery probe uses source; this is the same
    // real store capability, not a replacement recovery implementation.
    return cancelOrphanedQueuedRuns(db as unknown as Parameters<typeof cancelOrphanedQueuedRuns>[0]);
  }
  if (action === "refuse-notice") {
    db.sqlite.exec("CREATE TEMP TRIGGER fixture_refuse_notice BEFORE INSERT ON studio_run_notices BEGIN SELECT RAISE(ABORT, 'fixture notice failure'); END;");
    return { installed: true };
  }
  if (action === "allow-notice") {
    db.sqlite.exec("DROP TRIGGER fixture_refuse_notice");
    return { removed: true };
  }
  throw new Error("Unknown fixture command");
}

process.on("message", (message: unknown) => {
  const id = own(message, "id"), action = own(message, "action");
  if (typeof id !== "number" || typeof action !== "string") return;
  void command(action, own(message, "payload")).then(value => send({ id, ok: true, value }),
    () => send({ id, ok: false, error: "Fixture command failed" })); // Never echo configuration/bearers.
});
process.on("disconnect", () => {
  if (!closed) void lifecycle?.close().catch(() => undefined);
});
send({ event: "paused", pid: process.pid });
