// Run again (`POST /studio/v1/runs/{runId}/rerun`) on `omega serve --run-store-url` (Postgres): the run's link and thread are in
// Postgres, so the rerun finds them there, on this server and on a second one with its own SQLite file, and the new run names
// the run it repeats. Runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the cases are reported skipped.
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-rerun-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

/** A statement on the test database as its owner, outside any server (as run-store-url-projects.postgres.test.ts does). */
type Admin = { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
async function admin(text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { Client } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Client: new (config: object) => Admin };
  const client = new Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}

async function serve() {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe.skipIf(url === undefined || url === "")("run again on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a stateless run runs again on this server and on a second one, and the new run names the run it repeats", async () => {
    const a = await serve(), b = await serve();
    const run = await a.client.run({ entry: "greet", input: "Ada" });
    expect(run.status).toBe("succeeded");
    const again = await a.client.rerun(run.id);
    expect(again.status).toBe("succeeded");
    expect(again.id).not.toBe(run.id);
    expect(again.policy?.rerunOf).toBe(run.id);
    // B has its own SQLite file: the run's link (its entry) can only come from Postgres.
    const fromB = await b.client.rerun(run.id);
    expect(fromB.status).toBe("succeeded");
    expect(fromB.policy?.rerunOf).toBe(run.id);
    expect(fromB.threadId).toBeNull();
  });

  it("a run on a thread runs again on its thread, found in Postgres", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.client.createThread({ entryId: "greet" });
    const run = await a.client.runOnThread(thread.id, { input: "Ada" });
    expect(run.status).toBe("succeeded");
    const again = await b.client.rerun(run.id);
    expect(again.status).toBe("succeeded");
    expect(again.threadId).toBe(thread.id);
    expect(again.policy?.rerunOf).toBe(run.id);
    expect((await a.client.threadRuns(thread.id)).runs.map((item) => item.id)).toContain(again.id);
  });

  it("a rerun's run detail and its thread's run items name the run it repeats, as Studio's 'Rerun of', compare and history read them", async () => {
    const a = await serve();
    const thread = await a.client.createThread({ entryId: "greet" });
    const first = await a.client.runOnThread(thread.id, { input: "Ada" });
    const second = await a.client.rerun(first.id);
    const third = await a.client.rerun(second.id);
    // The run detail: a replay of the run it repeats, from the start, rooted at the chain's first run (as without a URL).
    expect((await a.client.getRun(second.id)).lineage).toMatchObject({
      relation: "replay", parentRunId: first.id, parentCheckpointId: null, parentStep: null, rootRunId: first.id, editedNodeIds: [], inheritedNodeIds: []
    });
    expect((await a.client.getRun(third.id)).lineage).toMatchObject({ relation: "replay", parentRunId: second.id, rootRunId: first.id });
    expect((await a.client.getRun(first.id)).lineage).toBeUndefined();
    // The thread's run items: the history groups versions by parentRunId and relation.
    const runs = (await a.client.getThread(thread.id)).runs;
    expect(runs.find((item) => item.id === second.id)).toMatchObject({ parentRunId: first.id, relation: "replay" });
    expect(runs.find((item) => item.id === third.id)).toMatchObject({ parentRunId: second.id, relation: "replay" });
    expect(runs.find((item) => item.id === first.id)?.parentRunId).toBeUndefined();
  });

  it("a second server on the same Postgres sees a rerun's lineage: its run detail and its thread's run items name the run it repeats", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.client.createThread({ entryId: "greet" });
    const first = await a.client.runOnThread(thread.id, { input: "Ada" });
    const second = await a.client.rerun(first.id);
    // B has its own SQLite file: the lineage it reads can only come from Postgres.
    expect((await b.client.getRun(second.id)).lineage).toMatchObject({ relation: "replay", parentRunId: first.id, rootRunId: first.id });
    // A rerun started on B of A's rerun is rooted at the chain's first run, read from Postgres.
    const third = await b.client.rerun(second.id);
    expect((await a.client.getRun(third.id)).lineage).toMatchObject({ relation: "replay", parentRunId: second.id, rootRunId: first.id });
    const runs = (await b.client.getThread(thread.id)).runs;
    expect(runs.find((item) => item.id === second.id)).toMatchObject({ parentRunId: first.id, relation: "replay" });
    expect(runs.find((item) => item.id === third.id)).toMatchObject({ parentRunId: second.id, relation: "replay" });
  });

  it("a rerun whose lineage write Postgres rejects still answers, the server keeps serving, and the failure is a named warning", async () => {
    const a = await serve();
    const first = await a.client.run({ entry: "greet", input: "Ada" });
    // A real rejection from Postgres: a trigger that refuses every lineage row.
    await admin(`CREATE FUNCTION "${SCHEMA}".refuse_lineage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'lineage refused'; END $$`);
    await admin(`CREATE TRIGGER refuse_lineage BEFORE INSERT ON "${SCHEMA}".studio_run_lineage FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse_lineage()`);
    const warned: unknown[][] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warned.push(args); });
    try {
      const again = await a.client.rerun(first.id);
      expect(again.status).toBe("succeeded");
      await vi.waitFor(() => { expect(warned.some((args) => args[0] === "studio_rerun_lineage_failed")).toBe(true); });
      const named = warned.find((args) => args[0] === "studio_rerun_lineage_failed")!;
      expect(named[1]).toMatchObject({ runId: again.id, parentRunId: first.id });
      // The warning names the failure without the database's message.
      expect(JSON.stringify(named)).not.toContain("lineage refused");
      expect((await a.client.getRun(again.id)).lineage).toBeUndefined();
      // The server still serves.
      expect((await a.client.run({ entry: "greet", input: "Bo" })).status).toBe("succeeded");
    } finally { warn.mockRestore(); }
  });

  it("the Postgres policy store copies a run's stream fields to the run that repeats it, keeping that run's own policy, read through a second handle", async () => {
    // With a URL no public route gives a run stream fields (a run stream does not record its query modes; crons answer 501), so the
    // store method retry.ts calls is exercised directly: two handles on one database, as two servers have.
    await serve();
    const testing = await import("@omega/studio/testing") as Record<string, unknown>;
    type Policies = { set(policy: Record<string, unknown>): Promise<void>; inheritStreamFields(from: string, to: string, at: string): Promise<void>; get(runId: string): Promise<Record<string, unknown> | undefined> };
    const open = testing.createPostgresStudioRunStore as (url: string) => Promise<{ policies: Policies; close(): Promise<void> }>;
    const one = await open(url!), two = await open(url!);
    const at = "2026-11-22T00:00:00.000Z";
    try {
      await one.policies.set({ runId: "run_with_fields", createdAt: at, streamMode: ["values", "updates"], streamSubgraphs: true, streamResumable: true });
      await one.policies.set({ runId: "run_again", createdAt: at, rerunOf: "run_with_fields", durability: "exit" });
      await one.policies.inheritStreamFields("run_with_fields", "run_again", at);
      expect(await two.policies.get("run_again")).toMatchObject({
        runId: "run_again", rerunOf: "run_with_fields", durability: "exit", streamMode: ["values", "updates"], streamSubgraphs: true, streamResumable: true
      });
      // A run with none of them gives nothing: the rerun's policy is left as it was.
      await one.policies.set({ runId: "run_plain", createdAt: at });
      await one.policies.set({ runId: "run_plain_again", createdAt: at, rerunOf: "run_plain" });
      await one.policies.inheritStreamFields("run_plain", "run_plain_again", at);
      const plain = await two.policies.get("run_plain_again");
      expect(plain).toMatchObject({ runId: "run_plain_again", rerunOf: "run_plain" });
      expect(plain).not.toHaveProperty("streamMode");
    } finally { await one.close(); await two.close(); }
  });
});
