// A run on a thread made through `omega serve --run-store-url` (Postgres): the thread is created through the run store
// seam, so starting a run on it and reading the thread's runs must find it there, on this server and on a second server
// with its own SQLite file. Runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the cases are reported skipped.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-thread-run-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

async function serve() {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe.skipIf(url === undefined || url === "")("a run on a thread made with a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a thread created through the URL store takes a stateful run, on this server and on a second one, and lists both runs", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.client.createThread({ entryId: "greet" });
    const first = await a.client.runOnThread(thread.id, { input: "Ada" });
    expect(first.status).toBe("succeeded");
    expect(first.threadId).toBe(thread.id);
    // B has its own SQLite file, which holds no thread: it can only find this one in Postgres.
    const second = await b.client.runOnThread(thread.id, { input: "Bo" });
    expect(second.status).toBe("succeeded");
    expect(second.threadId).toBe(thread.id);
    // The thread-run follow-up read: the thread's run list, on the other server.
    const listed = (await a.client.threadRuns(thread.id)).runs;
    expect(listed.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(listed.every((item) => item.threadId === thread.id)).toBe(true);
    expect((await b.client.getThread(thread.id)).id).toBe(thread.id);
  });

  it("a run on a thread no store has is still 404 thread_not_found, before the body is read", async () => {
    const a = await serve();
    const response = await fetch(`${a.handle.url}/studio/v1/threads/no-such-thread/runs`, {
      method: "POST", headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" }, body: "{not json"
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("thread_not_found");
  });
});
