// Cloud-only process fixture for a managed revision on a Postgres run store: the start payload carries `runStoreUrl`.
// IPC coordinates start, inspect and close; production code owns admission and recovery, and the test reads Postgres.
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

function observeStartup(): void {
  // Writable opens of the SQLite file beside the run store (the bootstrap's own and the serving store's).
  const open = StudioDevStore.open;
  StudioDevStore.open = async (...args) => {
    const opened = await open.apply(StudioDevStore, args);
    writableOpens++;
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
  // Optional: the code digest a managed deploy gives its revision container.
  const digest = own(payload, "revisionDigest");
  const config: AgentServerOptions & { readonly runStoreUrl: string } = {
    projectPath: text(own(payload, "projectPath")), storePath: text(own(payload, "storePath")),
    token: text(own(payload, "bearer")), host: "127.0.0.1", port, graceMs: 30_000, runStoreUrl: text(own(payload, "runStoreUrl")),
    // Run notices are queued in the store and never sent: the address is not reachable and no credential is given.
    env: { OMEGA_DEPLOY_NAME: "revision-process-fixture", OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: String(revision),
      OMEGA_DEPLOY_ENV: "preview", OMEGA_RUN_EVENTS_URL: "http://127.0.0.1:9/events",
      ...(digest === undefined ? {} : { OMEGA_DEPLOY_REVISION_DIGEST: text(digest) }) }
  };
  observeStartup();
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
    lifecycle = await startAgentServer({ ...config,
      ...(mode === "bootstrap" ? { managedRuntime: { expectedAdmissionGeneration: generation } } : {}) });
  }
  return { pid: process.pid, url: `http://127.0.0.1:${port}`, controlUrl, driver, receipt, workerStarts, writableOpens };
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
  throw new Error("Unknown fixture command");
}

process.on("message", (message: unknown) => {
  const id = own(message, "id"), action = own(message, "action");
  if (typeof id !== "number" || typeof action !== "string") return;
  // Never echo configuration or bearers: a failure is reported as a fixed sentence.
  void command(action, own(message, "payload")).then(value => send({ id, ok: true, value }),
    () => send({ id, ok: false, error: "Fixture command failed" }));
});
process.on("disconnect", () => {
  if (!closed) void lifecycle?.close().catch(() => undefined);
});
send({ event: "paused", pid: process.pid });
