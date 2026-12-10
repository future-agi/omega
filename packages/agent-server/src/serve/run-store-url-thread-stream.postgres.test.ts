// `omega serve --run-store-url`: the thread stream reads the thread's runs and links from the run store and follows their
// events from Postgres, so a run another server started on the thread reaches this server's stream. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { openStudioEventStream, type StudioSseFrame } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-thread-stream-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function testing() {
  const mod = await import("@omega/studio/testing") as Record<string, unknown>;
  return { drop: mod.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void> };
}

async function serve(runStoreUrl: string | undefined) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const options = { projectPath: FIXTURE, port: 0, token, storePath, ...(runStoreUrl === undefined ? {} : { runStoreUrl }) };
  const handle = await startAgentServer(options as AgentServerOptions);
  handles.push(handle);
  return { handle, token, client: new StudioClient({ baseUrl: handle.url, token }) };
}

/** The thread's stream on `served`, held open until the test ends; resolves with the first frame matching `match`. */
async function frameOn(served: { handle: AgentServerHandle; token: string }, threadId: string, match: (frame: StudioSseFrame) => boolean, afterReplay?: () => Promise<unknown>, ms = 10_000): Promise<StudioSseFrame> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = new Promise<StudioSseFrame>((resolve, reject) => {
      const stream = openStudioEventStream({
        url: `${served.handle.url}/studio/v1/threads/${encodeURIComponent(threadId)}/stream`, token: served.token, signal: controller.signal,
        isTerminal: () => false, maxReconnects: 0, idleTimeoutMs: 0, onFrame: (frame) => {
          if (match(frame)) resolve(frame);
          if (frame.event === "studio.replayed") void afterReplay?.().catch(reject);
        }
      });
      void stream.done.catch(() => undefined);
    });
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Missing progress: the thread stream's frame")), ms); });
    return await Promise.race([found, late]);
  } finally { if (timer !== undefined) clearTimeout(timer); controller.abort(); }
}

const endOf = (runId: string) => (frame: StudioSseFrame) => frame.event === "studio.end" && (JSON.parse(frame.data) as { runId: string }).runId === runId;

describe.skipIf(url === undefined || url === "")("thread stream on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await (await testing()).drop(url!, SCHEMA); });

  it("a thread stream on a URL opens an SSE stream and replays a run started on that thread on another server", async () => {
    const a = await serve(url!), b = await serve(url!);
    const thread = await a.client.createThread({ name: "pg-stream" });
    const run = await a.client.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    expect(run.status).toBe("succeeded");
    // Server b has neither the thread nor the run in its own file.
    const controller = new AbortController();
    const response = await fetch(`${b.handle.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/stream`, {
      headers: { authorization: `Bearer ${b.token}`, accept: "text/event-stream" }, signal: controller.signal
    });
    try {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally { controller.abort(); }
    const ended = await frameOn(b, thread.id, endOf(run.id));
    expect(JSON.parse(ended.data)).toMatchObject({ kind: "studio.end", runId: run.id, status: "succeeded" });
  });

  it("a thread stream on a URL follows a run started on that thread on another server after it opened", async () => {
    const a = await serve(url!), b = await serve(url!);
    const thread = await a.client.createThread({ name: "pg-stream-live" });
    // The stream opens and replays the empty thread; only then is the run started on the other server.
    let started: Promise<{ id: string }> | undefined;
    const ended = await frameOn(b, thread.id, (frame) => frame.event === "studio.end", async () => {
      started = a.client.runOnThread(thread.id, { entry: "greet", input: { name: "Bea" } });
      await started;
    });
    expect(JSON.parse(ended.data)).toMatchObject({ runId: (await started)!.id, status: "succeeded" });
  });

  it("a thread stream on a URL for a thread that does not exist answers 404 before any SSE bytes", async () => {
    const { handle, token } = await serve(url!);
    const response = await fetch(`${handle.url}/studio/v1/threads/thread-nobody/stream`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
    expect(await response.text()).not.toContain(url!);
  });

  it("a thread stream without a URL still opens an SSE stream", async () => {
    const { handle, token, client } = await serve(undefined);
    const thread = await client.createThread({ name: "local-stream" });
    const controller = new AbortController();
    const response = await fetch(`${handle.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/stream`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" }, signal: controller.signal
    });
    try {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally { controller.abort(); }
  });
});
