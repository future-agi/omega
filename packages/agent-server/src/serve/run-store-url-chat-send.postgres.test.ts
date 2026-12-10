// `omega serve --run-store-url`: a chat send, edit or retry reads its thread from the run store and reserves its turn in
// Postgres (studio_chat_starts), so a second server on the same URL answers for a thread the first created. The agent
// behaviour (replies, branches, busy threads) is proven with a chat agent in packages/studio; this file proves the serve
// wiring: the routes are no longer refused, and they reach Postgres. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-chat-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function testing() {
  const mod = await import("@omega/studio/testing") as Record<string, unknown>;
  return { drop: mod.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void> };
}

async function serve() {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, storePath, client: new StudioClient({ baseUrl: handle.url, token }) };
}

async function post(handle: AgentServerHandle, token: string, route: string, body: unknown) {
  const response = await fetch(`${handle.url}${route}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  return { status: response.status, text: await response.text() };
}

/** The reservations in Postgres (studio_chat_starts), read directly. */
async function chatStarts(): Promise<number> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as {
    Pool: new (config: object) => { query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>; end(): Promise<void> }
  };
  const pool = new Pool({ connectionString: url!, options: `-c search_path=${SCHEMA}` });
  try { return Number((await pool.query("SELECT COUNT(*) AS n FROM studio_chat_starts")).rows[0]?.n); } finally { await pool.end(); }
}

describe.skipIf(url === undefined || url === "")("chat sends on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await (await testing()).drop(url!, SCHEMA); });

  it("a chat send on a URL is not refused: it reads the thread from Postgres, and a thread with no entry answers 400 and reserves nothing", async () => {
    const { handle, token, client } = await serve();
    const thread = await client.createThread({ name: "pg-chat" });
    const answer = await post(handle, token, `/studio/v1/threads/${encodeURIComponent(thread.id)}/chat/messages`, { message: "hello" });
    expect(answer.status).toBe(400);
    expect(answer.text).toContain("has no entry yet");
    expect(answer.text).not.toContain("not yet supported");
    expect(answer.text).not.toContain(url!);
    expect(await chatStarts()).toBe(0);
  });

  it("a chat send, edit and retry on a URL for a thread that does not exist answer 404 thread_not_found", async () => {
    const { handle, token } = await serve();
    const id = encodeURIComponent("thread-nobody");
    for (const [route, body] of [
      [`/studio/v1/threads/${id}/chat/messages`, { message: "hello" }],
      [`/studio/v1/threads/${id}/chat/turns/turn-1/edit`, { message: "again" }],
      [`/studio/v1/threads/${id}/chat/replies/run-1/retry`, {}]
    ] as const) {
      const answer = await post(handle, token, route, body);
      expect(answer.status).toBe(404);
      expect(answer.text).toContain("thread_not_found");
      expect(answer.text).not.toContain(url!);
    }
    expect(await chatStarts()).toBe(0);
  });

  it("a chat send on a URL is answered by another server from the thread's entry in Postgres: a workflow thread is not a chat thread", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.client.createThread({});
    expect((await a.client.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } })).status).toBe("succeeded");
    // Server b has neither the thread nor its run in its own file: it learns both, and the thread's entry, from Postgres.
    const id = encodeURIComponent(thread.id);
    for (const [route, body] of [
      [`/studio/v1/threads/${id}/chat/messages`, { message: "hello" }],
      [`/studio/v1/threads/${id}/chat/turns/turn-1/edit`, { message: "hello" }],
      [`/studio/v1/threads/${id}/chat/replies/run-1/retry`, {}]
    ] as const) {
      const answer = await post(b.handle, b.token, route, body);
      expect(answer.status).toBe(409);
      expect(answer.text).toContain("entry_unavailable");
      expect(answer.text).toContain("chat is for agent entries");
    }
    expect(await chatStarts()).toBe(0);
  });
});
