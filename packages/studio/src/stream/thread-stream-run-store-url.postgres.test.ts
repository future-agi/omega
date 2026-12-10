// The thread stream on a Postgres run store URL: two Studio servers (each with its own SQLite file, the real run store
// opened by openStudioRunStoreUrl) share one database, so a run another server started on the thread reaches this
// server's stream only through Postgres: its link, its stored events and its end. Runs only when OMEGA_TEST_POSTGRES_URL
// names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { openStudioEventStream, StudioClient, type StudioSseFrame } from "@omega/studio-protocol";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
/** One deployment's synthetic mask key: these servers share one mask set, as every server of a deployment does. */
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const SCHEMA = "omega_thread_stream_url";
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-studio-thread-stream-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function chatModel() {
  let hold: Promise<void> | undefined;
  let entered: (() => void) | undefined;
  const model = functionModel({
    id: "thread-stream-url-function-deterministic", stream: true,
    respond: async (request) => {
      if (hold !== undefined) { entered?.(); await hold; }
      const users = request.messages.filter((message) => message.role === "user");
      const last = users.at(-1)!.content;
      return `Reply ${users.length} to ${typeof last === "string" ? last : JSON.stringify(last)}`;
    }
  });
  const holdNext = () => {
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = () => { hold = undefined; resolve(); }; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    return { started, release };
  };
  return { model, holdNext };
}

function project(root: string, model: ReturnType<typeof chatModel>["model"]): StudioProject {
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", tools: [], memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "helper", kind: "agent", label: "helper", source: { module: "./helper.ts", export: "helper" }, body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
  };
  return { name: "thread-stream-url", root, source: "manifest", secretValues: [], entries: [entry] };
}

let serial = 0;
async function boot() {
  serial += 1;
  const { model, holdNext } = chatModel();
  const external = await openStudioRunStoreUrl(url!, { schema: SCHEMA, masks: TEST_MASKS });
  const devStore = await StudioDevStore.open({ location: path.join(dir, `server-${String(serial)}.sqlite`), runs: external.runs, runStore: external.store });
  let server: StudioServerHandle;
  try { server = await startStudioServer({ sharedMasks: external.masks!, project: project(dir, model), devStore }); }
  catch (error) { devStore.close(); await external.close(); throw error; }
  cleanups.push(async () => { await server.close(); devStore.close(); await external.close(); });
  return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }), holdNext };
}

/** A thread stream held open: every frame it receives, and a wait for one (a failure watchdog, not a synchronizer). */
function observeThread(server: StudioServerHandle, threadId: string, lastEventId?: string) {
  const frames: StudioSseFrame[] = [];
  const waiters = new Set<{ match: (frame: StudioSseFrame) => boolean; resolve: (frame: StudioSseFrame) => void }>();
  const stream = openStudioEventStream({
    url: `${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/stream`, token: server.token,
    ...(lastEventId === undefined ? {} : { lastEventId }),
    isTerminal: () => false, maxReconnects: 0, idleTimeoutMs: 0,
    onFrame: (frame) => {
      frames.push(frame);
      for (const waiter of [...waiters]) if (waiter.match(frame)) { waiters.delete(waiter); waiter.resolve(frame); }
    }
  });
  void stream.done.catch(() => undefined);
  cleanups.push(async () => { stream.close(); await Promise.allSettled([stream.done]); });
  const until = async (match: (frame: StudioSseFrame) => boolean, label: string, ms = 10_000) => {
    const existing = frames.find(match);
    if (existing !== undefined) return existing;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiter!: { match: typeof match; resolve: (frame: StudioSseFrame) => void };
    const arrived = new Promise<StudioSseFrame>((resolve) => { waiter = { match, resolve }; waiters.add(waiter); });
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Missing progress: ${label}`)), ms); });
    try { return await Promise.race([arrived, late]); } finally { waiters.delete(waiter); if (timer !== undefined) clearTimeout(timer); }
  };
  return {
    frames,
    replayed: () => until((frame) => frame.event === "studio.replayed", "the replay marker"),
    ended: (runId: string, status: string) => until((frame) => {
      if (frame.event !== "studio.end") return false;
      const data = JSON.parse(frame.data) as { runId: string; status: string };
      return data.runId === runId && data.status === status;
    }, `${runId} to end ${status}`),
    eventsOf: (runId: string) => frames.filter((frame) => frame.event !== "studio.end" && frame.event !== "studio.replayed" && frame.id?.startsWith(`${runId}:`))
  };
}

describe.skipIf(url === undefined || url === "")("thread stream on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await dropPostgresStudioRunStoreSchema(url!, SCHEMA); });

  it("a thread stream on a URL streams a run started on that thread, including one started on another server", async () => {
    const a = await boot(), b = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    const first = await a.client.sendChatMessage(thread.id, { message: "one" });
    const watch = observeThread(b.server, thread.id);
    // The stored run is replayed on the server that did not start it.
    await watch.replayed();
    await watch.ended(first.id, "succeeded");
    expect(watch.eventsOf(first.id).length).toBeGreaterThan(0);
    expect(watch.eventsOf(first.id).map((frame) => frame.id)).toEqual(watch.eventsOf(first.id).map((_, index) => `${first.id}:${String(index + 1)}`));
    // A run started on the other server after the stream opened joins it live, with its events and its end.
    const held = a.holdNext();
    const second = await a.client.sendChatMessage(thread.id, { message: "two" }, { background: true });
    await held.started;
    held.release();
    await watch.ended(second.id, "succeeded");
    expect(watch.eventsOf(second.id).length).toBeGreaterThan(0);
    // A run started on the stream's own server joins it too.
    const third = await b.client.sendChatMessage(thread.id, { message: "three" });
    await watch.ended(third.id, "succeeded");
  });

  it("a thread stream on a URL resumes after Last-Event-ID and replays the thread's later runs", async () => {
    const a = await boot(), b = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    const first = await a.client.sendChatMessage(thread.id, { message: "one" });
    const second = await a.client.sendChatMessage(thread.id, { message: "two" });
    const watch = observeThread(b.server, thread.id, `${first.id}:1`);
    await watch.replayed();
    await watch.ended(second.id, "succeeded");
    // The first run resumes inside itself: nothing at or before its first event is sent again.
    expect(watch.eventsOf(first.id).length).toBeGreaterThan(0);
    expect(watch.eventsOf(first.id).map((frame) => frame.id)).not.toContain(`${first.id}:1`);
    expect(watch.eventsOf(second.id).length).toBeGreaterThan(0);
  });

  it("a thread stream on a URL for an unknown thread answers 404 before any SSE bytes", async () => {
    const a = await boot();
    const response = await fetch(`${a.server.url}/studio/v1/threads/thread-nobody/stream`, { headers: { authorization: `Bearer ${a.server.token}`, accept: "text/event-stream" } });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
  });
});
