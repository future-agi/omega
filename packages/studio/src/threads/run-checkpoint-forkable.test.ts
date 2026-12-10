// A run that names an EARLIER checkpoint of an append-only thread (a native bridge thread, an Omega Agents session) is a
// 409 checkpoint_not_forkable that starts nothing; naming the head is an ordinary run. Real worker + fake bridge, and a real harness agent.
import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { scriptedModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_ENTRY_KINDS } from "../project/entry-kinds.js";
import { StudioWorkerHost } from "../worker/host.js";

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

/** POST a thread run that names `checkpointId`; the answer's status and error code. */
async function start(base: { readonly url: string; readonly token: string }, threadId: string, body: unknown): Promise<{ status: number; code?: string }> {
  const response = await fetch(`${base.url}/studio/v1/threads/${threadId}/runs`, {
    method: "POST", headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const json = await response.json().catch(() => undefined) as { error?: { code?: string } } | undefined;
  return { status: response.status, ...(json?.error?.code === undefined ? {} : { code: json.error.code }) };
}

describe("an earlier checkpoint of an append-only thread", () => {
  it("a native bridge thread: 409 checkpoint_not_forkable, nothing started; its head is an ordinary run", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-checkpoint-bridge-")));
    cleanups.push(async () => { rmSync(root, { recursive: true, force: true }); });
    copyFileSync(FAKE, path.join(root, "agent.mjs"));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: {
      command: [process.execPath, "agent.mjs", "--entries", JSON.stringify([{ id: "echo", label: "Echo", state: "native", streams: ["message"] }])]
    } }));
    const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve",
      workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
      typescript: { loader: "none", execArgv: [] }, env: { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" } });
    cleanups.push(() => host.close());
    expect(host.project.entries[0]?.loadError, "worker/child startup is setup").toBeUndefined();
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    cleanups.push(async () => { devStore.close(); });
    const server = await startStudioServer({ dev: host, devStore });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const thread = await client.createThread({ entryId: "echo" });
    const first = await client.runOnThread(thread.id, { input: "one" });
    const second = await client.runOnThread(thread.id, { input: "two" });
    expect([first.status, second.status]).toEqual(["succeeded", "succeeded"]);
    const earlier = first.checkpoints[0]!.id, head = second.checkpoints.at(-1)!.id;
    const runs = async () => (await client.threadRuns(thread.id)).runs.length;
    const before = await runs();
    expect(await start(server, thread.id, { input: "three", checkpointId: earlier })).toEqual({ status: 409, code: "checkpoint_not_forkable" });
    expect(await runs()).toBe(before);
    expect((await start(server, thread.id, { input: "three", checkpointId: head })).status).toBe(200);
    expect(await runs()).toBe(before + 1);
  }, 90_000);

  it("an Omega Agents session: 409 checkpoint_not_forkable, nothing started", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studio-checkpoint-agent-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: () => createOmegaAgent({ workspaceRoot: root,
      provider: scriptedModel({ stream: true, turns: ["One.", "Two.", "Three."] }) }) });
    expect(STUDIO_ENTRY_KINDS.some(kind => kind.matches(entry) && kind.kind === "omega-agent")).toBe(true);
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({ devStore, project: { root, name: "Agents", source: "manifest", secretValues: [], entries: [
      { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.ts", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
    ] } });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const thread = await client.createThread({ entryId: "helper" });
    const first = await client.sendChatMessage(thread.id, { message: "hello" }) as StudioRunView;
    const second = await client.sendChatMessage(thread.id, { message: "again" }) as StudioRunView;
    expect([first.status, second.status]).toEqual(["succeeded", "succeeded"]);
    const earlier = first.checkpoints[0]!.id;
    expect(earlier).not.toBe(second.checkpoints.at(-1)!.id);
    const runs = async () => (await client.threadRuns(thread.id)).runs.length;
    const before = await runs();
    expect(await start(server, thread.id, { input: "third", checkpointId: earlier })).toEqual({ status: 409, code: "checkpoint_not_forkable" });
    expect(await runs()).toBe(before);
  }, 90_000);
});
