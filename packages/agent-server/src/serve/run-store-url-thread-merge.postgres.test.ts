// A thread metadata update with `merge` on `omega serve --run-store-url` (Postgres): the keys are merged into the row in
// Postgres, not replaced and not dropped, as on the SQLite store; a plain update still replaces. Read back on a second server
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

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-thread-merge-url-")); });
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
  return { handle, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe.skipIf(url === undefined || url === "")("thread metadata merge on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("merge adds keys to the stored metadata in Postgres and keeps the others; a plain update replaces", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.client.createThread({ entryId: "greet", metadata: { team: "red", stage: "draft" } });
    await a.client.updateThread(thread.id, { metadata: { stage: "review", owner: "ana" }, merge: true });
    // B has its own SQLite file: it reads the merged row from Postgres.
    expect((await b.client.getThread(thread.id)).metadata).toMatchObject({ team: "red", stage: "review", owner: "ana" });
    await b.client.updateThread(thread.id, { metadata: { only: "this" } });
    const replaced = (await a.client.getThread(thread.id)).metadata;
    expect(replaced).toMatchObject({ only: "this" });
    expect(replaced).not.toHaveProperty("team");
  });
});
