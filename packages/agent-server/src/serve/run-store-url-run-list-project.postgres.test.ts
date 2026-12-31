// A run list on a run store URL (Postgres) carries both what the run path keeps there and what tracing projects add:
// each item's thread link is read from Postgres, and each item names its tracing project field (null when the run has
// none). Runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the case is reported skipped.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PostgresWorkflowRunStore } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-run-list-project-url-")); });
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

describe.skipIf(url === undefined || url === "")("a run list on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("names each run's thread link from Postgres and its tracing project field, on a second server with its own SQLite file", async () => {
    const a = await serve(), b = await serve();
    // The run creates its thread (ifNotExists create): with a URL that thread and the run's link are one Postgres transaction.
    const threadId = "url-list-project-thread";
    const run = await a.client.runOnThread(threadId, { entry: "greet", input: "Ada", ifNotExists: "create" });
    expect(run.status).toBe("succeeded");
    // B has its own SQLite file: the thread link it lists can only come from Postgres.
    const whole = vi.spyOn(PostgresWorkflowRunStore.prototype, "list");
    const listed = (await b.client.listRuns()).runs.find((item) => item.id === run.id);
    // The list reads light rows, never every record with all its checkpoints.
    expect(whole).not.toHaveBeenCalled();
    whole.mockRestore();
    expect(listed, "B lists A's run").toBeDefined();
    expect(listed).toMatchObject({ threadId, entryId: "greet" });
    // The tracing project field is part of every list item on a URL too; this run was recorded into none.
    expect(listed).toHaveProperty("project", null);
  });

  it("a run start that names a tracing project records it beside the run in Postgres: the project filter and the list item name it", async () => {
    const a = await serve();
    const auth = { authorization: `Bearer ${a.token}`, "content-type": "application/json" };
    // The project itself is kept in the local SQLite file; the run's tag is kept with the run, in Postgres.
    const made = await fetch(`${a.handle.url}/studio/v1/projects`, { method: "POST", headers: auth, body: JSON.stringify({ name: "url-project" }) });
    expect(made.status).toBe(201);
    const project = (await made.json() as { project: { id: string } }).project.id;
    // A run on a thread made just before, and a run that creates its thread: both are recorded into the project.
    const thread = await a.client.createThread({ entryId: "greet" });
    const start = async (pathname: string, body: Record<string, unknown>) => {
      const response = await fetch(`${a.handle.url}${pathname}`, { method: "POST", headers: auth, body: JSON.stringify({ entry: "greet", input: "Ada", ...body }) });
      const started = await response.json() as { id: string; status: string };
      expect(response.status, JSON.stringify(started)).toBe(200);
      return started;
    };
    const onThread = await start(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { project });
    const creating = await start("/studio/v1/threads/url-project-thread/runs", { ifNotExists: "create", project });
    const filtered = await fetch(`${a.handle.url}/studio/v1/runs?project=${encodeURIComponent(project)}`, { headers: auth });
    expect(filtered.status).toBe(200);
    expect((await filtered.json() as { runs: Array<{ id: string }> }).runs.map((item) => item.id).sort()).toEqual([onThread.id, creating.id].sort());
    const listed = (await a.client.listRuns()).runs;
    expect(listed.find((item) => item.id === onThread.id)).toMatchObject({ threadId: thread.id, project });
    expect(listed.find((item) => item.id === creating.id)).toMatchObject({ threadId: "url-project-thread", project });
    // A run that names no project still starts, untagged.
    const plain = await start(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, {});
    expect(plain.status).toBe("succeeded");
    expect((await a.client.listRuns()).runs.find((item) => item.id === plain.id)).toMatchObject({ project: null });
  });
});
