// Chat send, edit and retry on a Postgres run store URL: two Studio servers (each with its own SQLite file, the real run
// store opened by openStudioRunStoreUrl) share one database, so what one server starts the other can only know through
// Postgres. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioChatAgentMessage } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";
import { openPostgresPool, transaction, type PostgresPool } from "../runs/postgres-connection.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
/** One deployment's synthetic mask key: these servers share one mask set, as every server of a deployment does. */
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const SCHEMA = "omega_chat_url_servers";
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const textOf = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content));

/** A function model (deterministic, streaming) whose next reply can be held open by the test. */
function chatModel() {
  let hold: Promise<void> | undefined;
  let entered: (() => void) | undefined;
  const model = functionModel({
    id: "chat-url-function-deterministic", stream: true,
    respond: async (request) => {
      if (hold !== undefined) { entered?.(); await hold; }
      const users = request.messages.filter((message) => message.role === "user");
      return `Reply ${users.length} to ${textOf(users.at(-1)!.content)}`;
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
  return { name: "chat-url", root, source: "manifest", secretValues: [], entries: [entry] };
}

let serial = 0;
/** One Studio server on the shared database: its own SQLite file, the real Postgres run store, its own function model. */
async function boot(options: { readonly runtime?: RuntimeIdentity } = {}) {
  serial += 1;
  const { model, holdNext } = chatModel();
  const external = await openStudioRunStoreUrl(url!, { schema: SCHEMA, masks: TEST_MASKS });
  const devStore = await StudioDevStore.open({ location: path.join(dir, `server-${String(serial)}.sqlite`), runs: external.runs, runStore: external.store });
  let server: StudioServerHandle;
  try { server = await startStudioServer({ sharedMasks: external.masks!, project: project(dir, model), devStore, ...(options.runtime === undefined ? {} : { runtime: options.runtime }) }); }
  catch (error) { devStore.close(); await external.close(); throw error; }
  cleanups.push(async () => { await server.close(); devStore.close(); await external.close(); });
  return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }), holdNext };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

async function database(): Promise<PostgresPool> {
  const pool = await openPostgresPool(url!, SCHEMA, 2);
  cleanups.push(() => pool.end());
  return pool;
}

async function until(done: () => Promise<boolean>, label: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const agentAt = (messages: readonly unknown[], index: number) => messages[index] as StudioChatAgentMessage;

describe.skipIf(url === undefined || url === "")("chat on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await dropPostgresStudioRunStoreSchema(url!, SCHEMA); });

  it("a chat send on a URL starts a reply on a thread created there, and the chat view on another server shows it", async () => {
    const a = await boot(), b = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    const reply = await a.client.sendChatMessage(thread.id, { message: "hello" });
    expect(reply).toMatchObject({ status: "succeeded", threadId: thread.id, entryId: "helper" });
    const view = await b.client.chat(thread.id);
    expect(view.transcript.map((message) => [message.role, message.text])).toEqual([["user", "hello"], ["agent", "Reply 1 to hello"]]);
    expect(view.leaf).toBe(reply.id);
    expect(view.activeRunId).toBeNull();
    // The second server continues the conversation: its turn is given the reply the first server wrote.
    const next = await b.client.sendChatMessage(thread.id, { message: "again" });
    expect(next.status).toBe("succeeded");
    expect((await a.client.chat(thread.id)).transcript.map((message) => message.text)).toEqual(["hello", "Reply 1 to hello", "again", "Reply 2 to again"]);
    // The reservation is gone once the turn started, and it was kept in Postgres.
    expect((await (await database()).query("SELECT thread_id FROM studio_chat_starts")).rows).toEqual([]);
  });

  it("a chat send on a URL while the thread has a running run is refused as busy on another server too", async () => {
    const a = await boot(), b = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    await a.client.sendChatMessage(thread.id, { message: "one" });
    const held = a.holdNext();
    const running = await a.client.sendChatMessage(thread.id, { message: "two" }, { background: true });
    await held.started;
    const busy = await refusal(b.client.sendChatMessage(thread.id, { message: "three" }));
    expect([busy.status, busy.code]).toEqual([409, "thread_busy"]);
    expect(busy.message).toContain("Wait for the answer or stop it");
    expect((await refusal(b.client.retryChatReply(thread.id, running.id))).code).toBe("thread_busy");
    expect((await refusal(b.client.editChatMessage(thread.id, "turn", { message: "x" }))).code).toBe("thread_busy");
    expect((await b.client.chat(thread.id)).activeRunId).toBe(running.id);
    held.release();
    await until(async () => (await b.client.chat(thread.id)).activeRunId === null, "the reply to end");
    // The thread takes a message again, from the other server.
    expect((await b.client.sendChatMessage(thread.id, { message: "three" })).status).toBe("succeeded");
    expect((await (await database()).query("SELECT thread_id FROM studio_chat_starts")).rows).toEqual([]);
  });

  it("two sends on one thread from two servers start exactly one reply", async () => {
    const a = await boot(), b = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    // Both replies are held, so whichever send starts keeps the thread busy until the assertions are made.
    const heldA = a.holdNext(), heldB = b.holdNext();
    const outcomes = await Promise.allSettled([
      a.client.sendChatMessage(thread.id, { message: "from a" }, { background: true }),
      b.client.sendChatMessage(thread.id, { message: "from b" }, { background: true })
    ]);
    heldA.release(); heldB.release();
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const refused = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")!;
    expect(refused.reason).toMatchObject({ status: 409, code: "thread_busy" });
    expect((await a.client.getThread(thread.id)).runs).toHaveLength(1);
  });

  it("a chat edit and a retry on a URL start their runs and are read on another server", async () => {
    const a = await boot(), b = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    await a.client.sendChatMessage(thread.id, { message: "one" });
    const second = await a.client.sendChatMessage(thread.id, { message: "two" });
    const original = await b.client.chat(thread.id);
    const turn2 = original.transcript[2]!.turn;
    // Edit turn 2 on the other server: a new branch after reply 1.
    const edited = await b.client.editChatMessage(thread.id, turn2, { message: "two, edited" });
    expect(edited.status).toBe("succeeded");
    const branch = await a.client.chat(thread.id);
    expect(branch.leaf).toBe(edited.id);
    expect(branch.transcript.map((message) => message.text)).toEqual(["one", "Reply 1 to one", "two, edited", "Reply 2 to two, edited"]);
    expect(branch.navigation[2]).toEqual({ choices: [{ id: turn2, leaf: second.id }, { id: branch.transcript[2]!.turn, leaf: edited.id }], index: 1 });
    expect((await b.client.chat(thread.id, second.id)).transcriptHash).toBe(original.transcriptHash);
    // Retry the edited reply on the first server: another attempt, read on the second.
    const retried = await a.client.retryChatReply(thread.id, edited.id);
    expect(retried.status).toBe("succeeded");
    const after = await b.client.chat(thread.id);
    expect(after.leaf).toBe(retried.id);
    expect(agentAt(after.transcript, 3)).toMatchObject({ runId: retried.id, status: "succeeded", text: "Reply 2 to two, edited" });
    expect(after.navigation[3]).toEqual({ choices: [{ id: edited.id, leaf: edited.id }, { id: retried.id, leaf: retried.id }], index: 1 });
    expect((await (await database()).query("SELECT thread_id FROM studio_chat_starts")).rows).toEqual([]);
  });

  it("a refused chat send on a URL leaves no reservation and starts no run", async () => {
    const a = await boot();
    const thread = await a.client.createThread({ entryId: "helper" });
    expect((await refusal(a.client.retryChatReply(thread.id, "run-nobody"))).status).toBe(404);
    expect((await refusal(a.client.editChatMessage(thread.id, "turn-nobody", { message: "x" }))).status).toBe(404);
    const db = await database();
    expect((await db.query("SELECT thread_id FROM studio_chat_starts")).rows).toEqual([]);
    expect((await db.query("SELECT run_id FROM studio_run_links WHERE thread_id = $1", [thread.id])).rows).toEqual([]);
  });

  describe("a managed revision", () => {
    const identity: RuntimeIdentity = { deploymentId: "dep-chat-url", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
    const key = runtimeKey(identity)!;

    /** Admits the revision (its live lease, the deployment's current admission) directly in the ledger, as the managed boot does. */
    async function admit(pool: PostgresPool) {
      await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
        VALUES ($1, $2, 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'prepared')`, [key, identity.deploymentId]);
      await transaction(pool, "admit", async (sql) => {
        await sql("INSERT INTO studio_admission_ledger VALUES ($1, 1, NULL, $2, NULL, NULL, NULL)", [identity.deploymentId, key]);
        await sql("INSERT INTO studio_admission VALUES ($1, 1, $2)", [identity.deploymentId, key]);
        await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key]);
      });
    }

    it("a managed revision's chat send on a URL writes under its revision gate; with its lease gone it starts nothing", async () => {
      const db = await database();
      // The schema exists once a server has opened it; the revision is admitted before it serves.
      const opener = await openStudioRunStoreUrl(url!, { schema: SCHEMA, masks: TEST_MASKS });
      cleanups.push(() => opener.close());
      await admit(db);
      const a = await boot({ runtime: identity });
      const thread = await a.client.createThread({ entryId: "helper" });
      const reply = await a.client.sendChatMessage(thread.id, { message: "hello" });
      expect(reply.status).toBe("succeeded");
      // The turn's run is the managed revision's: stamped with its runtime, under its admission.
      expect((await db.query("SELECT owner_runtime, status FROM studio_runs WHERE id = $1", [reply.id])).rows[0]).toMatchObject({ status: "succeeded" });
      expect((await db.query("SELECT thread_id FROM studio_chat_starts")).rows).toEqual([]);

      // Its lease ends: the next send is refused before anything is written.
      await db.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key]);
      const before = (await db.query("SELECT COUNT(*)::integer AS n FROM studio_runs")).rows[0]?.n;
      await expect(a.client.sendChatMessage(thread.id, { message: "again" })).rejects.toBeInstanceOf(StudioClientError);
      expect((await db.query("SELECT COUNT(*)::integer AS n FROM studio_runs")).rows[0]?.n).toBe(before);
      expect((await db.query("SELECT run_id FROM studio_run_links WHERE thread_id = $1", [thread.id])).rows).toEqual([{ run_id: reply.id }]);
      expect((await db.query("SELECT thread_id FROM studio_chat_starts")).rows).toEqual([]);
    });
  });
});
