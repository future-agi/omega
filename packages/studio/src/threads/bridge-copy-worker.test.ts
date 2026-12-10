// Real built protected Studio worker + Node fake-agent subprocess + HTTP + SQLite.
// The child is a deterministic native-history stand-in, NOT LangGraph/Python/native SDK proof.
// Only the isolated guarded-channel unit case below stubs the private lifecycle lookup.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeThreadStore, bridgeDataRoot } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";
import { STUDIO_IPC_PROTOCOL, type StudioIpcChannel } from "../worker/ipc.js";
import { createGuardedChannel } from "../boundary/guarded-channel.js";

const gate = vi.hoisted(() => ({ assertOpen: vi.fn(), assertServing: vi.fn() }));
vi.mock("../boundary/private-runtime-bridge.js", async importOriginal => ({
  ...await importOriginal<typeof import("../boundary/private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ ...gate, view: () => ({ generationId: "test" }) })
}));
const FAKE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

async function serve(copyMode = "ok", capable = true, fork = false) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-native-copy-worker-")));
  cleanups.push(async () => { rmSync(root, { recursive: true, force: true }); });
  copyFileSync(FAKE, path.join(root, "agent.mjs"));
  const entry = { id: "echo", label: "Echo", state: "native", streams: ["message"], ...(capable ? { threadCopy: "idle-full-history-v1" } : {}),
    ...(fork ? { threadFork: "idle-root-checkpoint-v1" } : {}) };
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: {
    command: [process.execPath, "agent.mjs", "--entries", JSON.stringify([entry]), "--copy-mode", copyMode]
  } }));
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve",
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] }, env: { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" } });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError, "worker/child startup is setup, never a product RED").toBeUndefined();
  expect(host.project.entries[0]?.body?.fixture).toBeDefined();
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); });
  const server = await startStudioServer({ dev: host, devStore });
  cleanups.push(() => server.close());
  const dataRoot = bridgeDataRoot(root, {});
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const original = await client.createThread({ entryId: "echo" });
  const first = await client.runOnThread(original.id, { input: "one" });
  expect(first.status, "the worker route must execute the first turn before testing copy").toBe("succeeded");
  const copyLog = path.join(dataRoot, "process", "copied.json");
  const copies = (): Array<{ entryId: string; sourceThreadId: string; targetThreadId: string; checkpointId?: string }> =>
    existsSync(copyLog) ? readFileSync(copyLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { client, original, first, copies, host, devStore, threads: new BridgeThreadStore(dataRoot, "echo") };
}

describe("native copy over real worker IPC", () => {
  it("R17C-WORKER-NATIVE-COPY reaches the child's copy route and continues an independent target", async () => {
    const { client, original, copies, threads, devStore, first } = await serve();
    const response = await client.copyThread(original.id).then(thread => ({ status: 201, thread }), error => ({ status: error.status, thread: undefined }));
    expect(response.status, "R17C-WORKER-NATIVE-COPY: worker-backed native copy must return 201").toBe(201);
    const target = response.thread!;
    expect(copies()).toEqual([{ entryId: "echo", sourceThreadId: original.id, targetThreadId: target.id }]);
    expect(threads.read(target.id)).toEqual(threads.read(original.id));
    expect(target.runs[0]).toMatchObject({ relation: "copy", parentRunId: first.id });
    expect((await devStore.runs.get(target.runs[0]!.id))?.input.sessionId).toBe(target.id);
    expect((await client.runOnThread(target.id, { input: "copy turn" })).output).toBe("native 1; first one");
    expect((await client.runOnThread(original.id, { input: "source turn" })).output).toBe("native 1; first one");
    expect((await client.runOnThread(target.id, { input: "third" })).output).toBe("native 2; first one");
    expect(threads.forgotten()).toEqual([]);
  }, 60_000);

  it("R17C-WORKER-BUSY-409 maps the child's busy result to Studio thread_busy, not a worker exception or blanket refusal", async () => {
    const { client, original, copies, threads } = await serve("busy");
    const error = await client.copyThread(original.id).catch(error => error);
    expect({ status: error.status, code: error.code }, "R17C-WORKER-BUSY-409: preserve the child's busy reason").toEqual({ status: 409, code: "thread_busy" });
    expect(copies()).toHaveLength(1);
    expect(threads.forgotten()).toEqual([]);
  }, 60_000);

  it("R17C-WORKER-RELOAD refuses a stale app even when the replacement entry fingerprint is unchanged", async () => {
    const { original, host, copies, threads } = await serve();
    const app = host.project.entries[0]!.body!.fixture!.app as unknown as { copyBridgeThread?: (source: string, target: string) => Promise<{ status: string }> };
    expect(app.copyBridgeThread, "R17C-WORKER-RELOAD: remote bridge app must expose copy").toBeTypeOf("function");
    await host.reload(["agent.mjs"]);
    expect(await app.copyBridgeThread!(original.id, "never-dispatched-target")).toEqual({ status: "not_dispatched" });
    expect(copies()).toEqual([]);
    expect(threads.forgotten()).toEqual([]);
  }, 90_000);

  it("F2-WORKER carries checkpointId over worker IPC to the child's copy route and types the refusals", async () => {
    const { original, host, copies, client } = await serve("ok", false, true);
    await client.runOnThread(original.id, { input: "two" });
    type Fork = (source: string, target: string, checkpointId: string) => Promise<{ status: string; threadId?: string }>;
    const app = host.project.entries[0]!.body!.fixture!.app as unknown as { forkBridgeThread?: Fork; copyBridgeThread?: unknown };
    expect(app.forkBridgeThread, "F2-WORKER: the remote bridge app must expose fork").toBeTypeOf("function");
    expect(await app.forkBridgeThread!(original.id, "fork-target", "older")).toEqual({ status: "copied", threadId: "fork-target" });
    expect(copies()).toEqual([{ entryId: "echo", sourceThreadId: original.id, targetThreadId: "fork-target", checkpointId: "older" }]);
    expect(await app.forkBridgeThread!(original.id, "fork-other", "no-such-checkpoint")).toEqual({ status: "checkpoint_not_found" });
    expect(copies().at(-1)).toMatchObject({ targetThreadId: "fork-other", checkpointId: "no-such-checkpoint" });
    // A fork capability alone is not a whole-thread copy.
    expect(await (app.copyBridgeThread as (source: string, target: string) => Promise<unknown>)(original.id, "whole-target")).toEqual({ status: "unsupported" });
    expect(copies()).toHaveLength(2);
  }, 60_000);

  it("GREEN control: unadvertised bridge capability stays append-only over IPC", async () => {
    const { client, original, copies, threads } = await serve("ok", false);
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
    expect(copies()).toEqual([]);
    expect(threads.forgotten()).toEqual([]);
  }, 60_000);

  it("R17C-SERVED-GATE checks serving at the actual copy acknowledgement send, not merely open", () => {
    // A lifecycle can be open without serving (before load or after a boundary yield).
    let serving = true;
    gate.assertOpen.mockImplementation(() => undefined);
    gate.assertServing.mockImplementation(() => { if (!serving) throw Object.assign(new Error("not serving"), { code: "STALE_GENERATION" }); });
    const sent: unknown[] = [];
    let listener!: (message: unknown) => void;
    const raw: StudioIpcChannel = {
      send(message, callback) { sent.push(message); callback?.(null); return true; },
      on(_event, value) { listener = value; }, off() {}
    };
    const channel = createGuardedChannel({} as never, raw);
    channel.on("message", () => undefined);
    const receive = (id: number) => listener({ p: STUDIO_IPC_PROTOCOL, t: "call", id, m: "copyBridgeThread", d: {} });
    const reply = (id: number) => channel.send({ p: STUDIO_IPC_PROTOCOL, t: "ok", id, d: { status: "copied", threadId: "target" } });
    receive(1); reply(1);
    expect(sent[0]).toMatchObject({ t: "ok" });
    receive(2); serving = false; reply(2);
    expect(sent[1], "R17C-SERVED-GATE: copy success must be rechecked at send time").toMatchObject({ t: "err", e: { code: "STALE_GENERATION" } });
    expect(gate.assertServing).toHaveBeenCalledTimes(2);
    expect(gate.assertOpen).not.toHaveBeenCalled();
  });
});
