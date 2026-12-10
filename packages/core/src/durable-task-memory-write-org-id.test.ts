/**
 * S8 (round 0d): a consolidated durable memory write names its record after the step AND the record's tenancy.
 *
 * With `consolidation` set, a `memory_write` step gives the consolidation planner its own record id. At 49002597f
 * that id was `mem_durable_<sha256 of the task, epoch, step and idempotency key>`, nothing about the record. In one
 * memory store shared by two tenants, the same task, epoch and step ids (a nightly task every organization or
 * workspace runs under the same name) gave both tenants' records one id. The snapshot the step exports just before
 * planning already holds the first tenant's record, so the second write's target looked unchanged since that
 * snapshot: its apply passed every check and replaced the record. Measured at 49002597f: acme's record was gone,
 * and globex's record sat under its id. Every attack below fails there for that reason.
 *
 * The id now also covers the record's scope and its agent, owner, organization, workspace and session ids (an absent
 * id counts as null). A record the step wrote before this change, under the step-only id (the literal below was
 * printed by 49002597f), keeps that id when its tenancy is the same, so re-running the step replaces it instead of
 * adding a copy. A record under that id in another tenancy is never the target.
 *
 * Round 2 (the S8 verifiers' bypasses, each failing at ce9d47e38):
 * - ATTACK C1: a record input that carries another tenant's record id (a `MemoryRecord` read back is assignable to the
 *   input type) made the step write under that id and replace that tenant's record. The step now drops the input's
 *   `id`, `createdAt` and `updatedAt`, and the apply refuses an added record whose id another tenancy holds.
 * - ATTACK C2: two steps at once on one store each passed their apply checks, and the later whole-store restore
 *   erased the earlier record while both steps reported "succeeded". The apply now restores only if the store still
 *   holds what its checks saw, and otherwise checks again, so the second step fails (its snapshot is stale) and says so.
 *
 * Round 3 (the second verifiers' bypasses, each failing at f32e02633):
 * - ATTACK C3: the apply's restore queue was per store object, or per path string for FileMemoryStore. Two
 *   SqliteMemoryStore.open(file) objects on one database, or two FileMemoryStore objects on one file through a
 *   symlinked directory, still lost a write while both steps reported "succeeded". The stores now compare the state
 *   the apply checked inside their own write lock (SQLite: the restore's BEGIN IMMEDIATE transaction).
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  SqliteMemoryStore,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type MemoryConnector,
  type MemoryRecord
} from "./index.js";

const AT = "2026-10-21T00:00:00.000Z";
/** The same nightly task, under the same names, in every tenant. */
const TASK = { taskId: "nightly-digest", epochId: "2026-10-21", stepId: "remember" } as const;
/** The id 49002597f gave this step's record, whatever the record was (printed by running the step at 49002597f). */
const PARENT_MINTED_ID = "mem_durable_30390941861672c09cf1ef0b";
const DURABLE_ID = /^mem_durable_[0-9a-f]{24}$/;

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Tenancy = Partial<Pick<MemoryRecord, "scope" | "agentId" | "ownerId" | "orgId" | "workspaceId" | "sessionId">>;
/** An agent record of agent-a, with `tenancy` spread over it (JSON input can spell an absent id as null). */
const note = (content: string, tenancy: object = {}): RecordInput =>
  ({ scope: "agent", agentId: "agent-a", kind: "semantic", content, tags: ["digest"], importance: 0.9, ...tenancy }) as RecordInput;

/** One memory store shared by every tenant. Each `run` is one tenant's run of the task, with its own journal. */
async function sharedMemory() {
  const memory = new InMemoryMemoryStore();
  const block = await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
  const lease: ContextLease = {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: "agent-a", agentId: "agent-a" },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
  const run = async (record: RecordInput) => {
    const steps = [createOmegaDurableTaskMemoryWriteStep({
      stepId: TASK.stepId, memory, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore(), lease, actorAgentId: "agent-a",
      consolidation: { receiptStore: new InMemoryMemoryConsolidationReceiptStore(), reviewerId: "lead", reviewEvidenceRefs: ["lease-review:lead-approved"] },
      record
    })];
    const epoch = await runOmegaDurableTaskEpoch({ ...TASK, journal: new InMemoryOmegaDurableTaskJournalStore(), steps, at: AT });
    const result = epoch.steps[0]?.result as { readonly status?: string; readonly memoryRecordId?: string } | undefined;
    return { status: epoch.status, stepStatus: result?.status, recordId: result?.memoryRecordId ?? "" };
  };
  return { memory, run };
}

const contents = async (memory: InMemoryMemoryStore) => (await memory.list()).map((record) => record.content).sort();

/** Pairs of tenancies that differ in one field. At 49002597f each pair's second write replaced the first's record. */
const TENANCY_PAIRS: ReadonlyArray<readonly [string, Tenancy, Tenancy]> = [
  ["two organizations", { orgId: "acme" }, { orgId: "globex" }],
  ["an organization and a record with none", {}, { orgId: "acme" }],
  ["two workspaces of one organization", { orgId: "acme", workspaceId: "billing" }, { orgId: "acme", workspaceId: "support" }],
  ["two users of one organization", { orgId: "acme", ownerId: "u-ana" }, { orgId: "acme", ownerId: "u-ben" }],
  ["two sessions of one organization", { orgId: "acme", sessionId: "s-1" }, { orgId: "acme", sessionId: "s-2" }],
  ["two agents", { agentId: "agent-a" }, { agentId: "agent-b" }],
  ["two scopes", { workspaceId: "billing" }, { scope: "workspace", workspaceId: "billing" }]
];

describe("two tenants run a durable task with the same task, epoch and step ids on one memory store", () => {
  for (const [name, first, second] of TENANCY_PAIRS) {
    it(`${name}: each keeps its own record, and the second write leaves the first untouched`, async () => {
      const { memory, run } = await sharedMemory();
      const one = await run(note("The first tenant's invoices close on the 25th.", first));
      expect(one).toMatchObject({ status: "succeeded", stepStatus: "succeeded", recordId: expect.stringMatching(DURABLE_ID) });
      const oneAsWritten = (await memory.list()).find((record) => record.id === one.recordId);
      expect(oneAsWritten).toMatchObject({ ...first, content: "The first tenant's invoices close on the 25th." });

      const two = await run(note("The second tenant's invoices close on the 3rd.", second));
      expect(two).toMatchObject({ status: "succeeded", stepStatus: "succeeded", recordId: expect.stringMatching(DURABLE_ID) });
      // At 49002597f the store held only the second tenant's record, under the first tenant's record id.
      expect(await contents(memory)).toEqual(["The first tenant's invoices close on the 25th.", "The second tenant's invoices close on the 3rd."]);
      expect(two.recordId).not.toBe(one.recordId);
      expect((await memory.list()).find((record) => record.id === one.recordId)).toEqual(oneAsWritten);
      expect((await memory.list()).find((record) => record.id === two.recordId)).toMatchObject({ ...second, content: "The second tenant's invoices close on the 3rd." });
    });
  }

  it("the positive twin: one tenant running the step again, with its journal lost, still holds one record", async () => {
    for (const tenancy of [{ orgId: "acme", workspaceId: "billing" }, {}]) {
      const { memory, run } = await sharedMemory();
      const first = await run(note("Invoices close on the 25th.", tenancy));
      const again = await run(note("Invoices close on the 26th now.", tenancy));
      expect(again).toMatchObject({ status: "succeeded", recordId: first.recordId });
      expect((await memory.list()).map((record) => [record.id, record.content])).toEqual([[first.recordId, "Invoices close on the 26th now."]]);
    }
  });

  it("an absent organization is one tenancy however it is spelled: absent, undefined or null", async () => {
    const ids: string[] = [];
    for (const tenancy of [{}, { orgId: undefined }, { orgId: null }] as const) {
      const { run } = await sharedMemory();
      ids.push((await run(note("Invoices close on the 25th.", tenancy))).recordId);
    }
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(DURABLE_ID);
  });
});

describe("a store written before this change", () => {
  /** The store as 49002597f left it after running the step for `tenancy`: its record under the step-only id. */
  async function storeWrittenByParent(tenancy: Tenancy) {
    const shared = await sharedMemory();
    const record = note("Invoices close on the 25th.", tenancy);
    await shared.memory.applyConsolidationWrite({
      ...record,
      id: PARENT_MINTED_ID,
      metadata: { omegaDurableTask: { ...TASK, writeMode: "memory_consolidation_receipt" } }
    });
    return { ...shared, parentRecord: (await shared.memory.list()).find((candidate) => candidate.id === PARENT_MINTED_ID) };
  }

  for (const tenancy of [{ workspaceId: "billing" }, { orgId: "acme", workspaceId: "billing" }]) {
    it(`re-running the step in the same tenancy (${JSON.stringify(tenancy)}) replaces the record under the id 49002597f minted, adding no copy`, async () => {
      const { memory, run, parentRecord } = await storeWrittenByParent(tenancy);
      expect(parentRecord).toBeDefined();
      const again = await run(note("Invoices close on the 26th now.", tenancy));
      expect(again).toMatchObject({ status: "succeeded", recordId: PARENT_MINTED_ID });
      expect((await memory.list()).map((record) => [record.id, record.content])).toEqual([[PARENT_MINTED_ID, "Invoices close on the 26th now."]]);
    });
  }

  it("another tenant running the step gets a record of its own and leaves that record untouched", async () => {
    const { memory, run, parentRecord } = await storeWrittenByParent({ orgId: "acme" });
    const globex = await run(note("Globex invoices close on the 3rd.", { orgId: "globex" }));
    // At 49002597f globex's write took the id 49002597f minted and replaced acme's record.
    expect(globex).toMatchObject({ status: "succeeded", recordId: expect.stringMatching(DURABLE_ID) });
    expect((await memory.list()).find((record) => record.id === PARENT_MINTED_ID)).toEqual(parentRecord);
    expect(globex.recordId).not.toBe(PARENT_MINTED_ID);
    expect((await memory.list()).find((record) => record.id === globex.recordId)).toMatchObject({ orgId: "globex", content: "Globex invoices close on the 3rd." });
  });
});

interface RunOptions {
  readonly journal?: InMemoryOmegaDurableTaskJournalStore;
  readonly idempotencyKey?: string;
  readonly allowSourceSnapshotDrift?: boolean;
}

/** One tenant's run of `task` on `memory`, with its own journal unless one is given (the lease names the store's first block). */
async function runOn(
  memory: MemoryConnector,
  record: RecordInput,
  task: { readonly taskId: string; readonly epochId: string; readonly stepId: string } = TASK,
  options: RunOptions = {}
) {
  const blocks = await memory.listBlocks();
  const block = blocks[0] ?? await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
  const lease: ContextLease = {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: "agent-a", agentId: "agent-a" },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
  const steps = [createOmegaDurableTaskMemoryWriteStep({
    stepId: task.stepId, memory, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore(), lease, actorAgentId: "agent-a",
    consolidation: {
      receiptStore: new InMemoryMemoryConsolidationReceiptStore(), reviewerId: "lead", reviewEvidenceRefs: ["lease-review:lead-approved"],
      ...(options.allowSourceSnapshotDrift !== undefined ? { allowSourceSnapshotDrift: options.allowSourceSnapshotDrift } : {})
    },
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    record
  })];
  const journal = options.journal ?? new InMemoryOmegaDurableTaskJournalStore();
  const epoch = await runOmegaDurableTaskEpoch({ taskId: task.taskId, epochId: task.epochId, journal, steps, at: AT });
  const result = epoch.steps[0]?.result as { readonly status?: string; readonly memoryRecordId?: string; readonly memoryRecord?: MemoryRecord } | undefined;
  return {
    status: epoch.status, stepStatus: result?.status, recordId: result?.memoryRecordId ?? "",
    replayed: epoch.steps[0]?.replayed, returnedRecord: result?.memoryRecord
  };
}

describe("ATTACK C1: the step's record input carries another tenant's record id", () => {
  it("globex re-writes acme's record read back, with its own orgId: globex gets its own id and acme's record survives", async () => {
    const { memory, run } = await sharedMemory();
    const acme = await run(note("Acme invoices close on the 25th.", { orgId: "acme" }));
    const acmeAsWritten = (await memory.list()).find((record) => record.id === acme.recordId)!;
    expect(acmeAsWritten).toMatchObject({ orgId: "acme" });
    // TypeScript accepts this: a MemoryRecord is assignable to Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">.
    const readBack: MemoryRecord = { ...acmeAsWritten, orgId: "globex", content: "Globex invoices close on the 3rd." };
    const globex = await run(readBack);
    // At ce9d47e38 the step "succeeded" under acme's id, and acme's id held globex's record.
    expect(globex).toMatchObject({ stepStatus: "succeeded", recordId: expect.stringMatching(DURABLE_ID) });
    expect(globex.recordId).not.toBe(acme.recordId);
    expect((await memory.list()).find((record) => record.id === acme.recordId)).toEqual(acmeAsWritten);
    expect((await memory.list()).find((record) => record.id === globex.recordId)).toMatchObject({ orgId: "globex", content: "Globex invoices close on the 3rd." });
  });

  it("the same tenant's record read back is still re-written in place under the step's id", async () => {
    const { memory, run } = await sharedMemory();
    const first = await run(note("Invoices close on the 25th.", { orgId: "acme" }));
    const readBack = (await memory.list()).find((record) => record.id === first.recordId)!;
    const again = await run({ ...readBack, content: "Invoices close on the 26th now." });
    expect(again).toMatchObject({ stepStatus: "succeeded", recordId: first.recordId });
    expect((await memory.list()).map((record) => [record.id, record.content])).toEqual([[first.recordId, "Invoices close on the 26th now."]]);
  });
});

describe("ATTACK C2 (concurrency): two steps at the same time on one store", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  /**
   * Sound: every step that reports "succeeded" has its own record (the content it wrote) in the store, and every
   * other step reports failure.
   */
  async function expectSound(memory: MemoryConnector, runs: ReadonlyArray<Awaited<ReturnType<typeof runOn>>>, wrote: readonly string[]) {
    const held = new Map((await memory.list()).map((record) => [record.id, record.content]));
    expect(runs.map((one) => one.stepStatus === "succeeded")).toEqual(runs.map((one, index) => held.get(one.recordId) === wrote[index]));
    expect(runs.every((one) => one.stepStatus === "succeeded" || one.stepStatus === "failed")).toBe(true);
    expect(runs.filter((one) => one.stepStatus === "succeeded").length).toBeGreaterThanOrEqual(1);
  }

  it("two organizations, the same step, one InMemoryMemoryStore", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
    const runs = await Promise.all([
      runOn(memory, note("Acme invoices close on the 25th.", { orgId: "acme" })),
      runOn(memory, note("Globex invoices close on the 3rd.", { orgId: "globex" }))
    ]);
    // At ce9d47e38 both steps "succeeded" and the store held one record.
    await expectSound(memory, runs, ["Acme invoices close on the 25th.", "Globex invoices close on the 3rd."]);
  });

  it("one organization, two different steps (distinct ids at every commit: the cause is the apply, not the id)", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
    const runs = await Promise.all([
      runOn(memory, note("Acme invoices close on the 25th.", { orgId: "acme" }), { ...TASK, stepId: "remember-invoices" }),
      runOn(memory, note("Acme payroll runs on the 28th.", { orgId: "acme" }), { ...TASK, stepId: "remember-payroll" })
    ]);
    expect(runs[0]!.recordId).not.toBe(runs[1]!.recordId);
    await expectSound(memory, runs, ["Acme invoices close on the 25th.", "Acme payroll runs on the 28th."]);
  });

  it("two FileMemoryStore objects (two caches) on one file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-s8-core-race-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file, { embedder: null }).createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
    const runs = await Promise.all([
      runOn(new FileMemoryStore(file, { embedder: null }), note("Acme invoices close on the 25th.", { orgId: "acme" })),
      runOn(new FileMemoryStore(file, { embedder: null }), note("Globex invoices close on the 3rd.", { orgId: "globex" }))
    ]);
    await expectSound(new FileMemoryStore(file, { embedder: null }), runs, ["Acme invoices close on the 25th.", "Globex invoices close on the 3rd."]);
  });

  it("with allowSourceSnapshotDrift, two organizations at once both land, each with its own record", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
    const runs = await Promise.all([
      runOn(memory, note("Acme invoices close on the 25th.", { orgId: "acme" }), TASK, { allowSourceSnapshotDrift: true }),
      runOn(memory, note("Globex invoices close on the 3rd.", { orgId: "globex" }), TASK, { allowSourceSnapshotDrift: true })
    ]);
    expect(runs.map((one) => one.stepStatus)).toEqual(["succeeded", "succeeded"]);
    expect((await memory.list()).map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
  });
});

describe("one journal shared by two tenants", () => {
  it("follow-up F3 (S8b; pinned as a known issue at f49b64885): the second tenant's step runs under its own key and writes its own record", async () => {
    const { memory } = await sharedMemory();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const acme = await runOn(memory, note("Acme invoices close on the 25th.", { orgId: "acme" }), TASK, { journal });
    const globex = await runOn(memory, note("Globex invoices close on the 3rd.", { orgId: "globex" }), TASK, { journal });
    // At f49b64885 the journal was keyed by task, epoch and step only: globex was replayed and got acme's record.
    expect(globex).toMatchObject({ stepStatus: "succeeded", replayed: false, returnedRecord: { orgId: "globex" } });
    expect(globex.recordId).not.toBe(acme.recordId);
    expect((await memory.list()).map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
  });

  it("an idempotency key per tenant keeps the steps apart: both write their own record", async () => {
    const { memory } = await sharedMemory();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const acme = await runOn(memory, note("Acme invoices close on the 25th.", { orgId: "acme" }), TASK, { journal, idempotencyKey: "nightly-digest:acme" });
    const globex = await runOn(memory, note("Globex invoices close on the 3rd.", { orgId: "globex" }), TASK, { journal, idempotencyKey: "nightly-digest:globex" });
    expect([acme.replayed, globex.replayed]).toEqual([false, false]);
    expect(globex.recordId).not.toBe(acme.recordId);
    expect((await memory.list()).map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
  });
});

describe("ATTACK C3 (concurrency): two store objects on one database file, or one file through two paths", () => {
  const dirs: string[] = [];
  const closers: Array<() => void> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) close();
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  async function scratch(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-s8r3-core-"));
    dirs.push(dir);
    return dir;
  }
  /** `count` SqliteMemoryStore objects opened on one database file, the first one seeded with the lease's block. */
  async function sqliteObjects(count: number, file?: string): Promise<SqliteMemoryStore[]> {
    file ??= path.join(await scratch(), "memory.sqlite");
    const stores: SqliteMemoryStore[] = [];
    for (let index = 0; index < count; index += 1) {
      const store = await SqliteMemoryStore.open(file);
      closers.push(() => store.close());
      stores.push(store);
    }
    await stores[0]!.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
    return stores;
  }
  const invoices = async (memory: MemoryConnector) =>
    (await memory.list()).filter((record) => record.content.includes("invoices close")).map((record) => [record.orgId, record.content]).sort();
  const ACME = "Acme invoices close on the 25th.";
  const GLOBEX = "Globex invoices close on the 3rd.";

  it("two SqliteMemoryStore objects, two organizations at once, by default: every step that reports succeeded holds its record", async () => {
    const [seed, a, b] = await sqliteObjects(3);
    const runs = await Promise.all([runOn(a!, note(ACME, { orgId: "acme" })), runOn(b!, note(GLOBEX, { orgId: "globex" }))]);
    // At f32e02633 each object had its own restore queue: both steps succeeded and the database held one record.
    const held = new Map((await seed!.list()).map((record) => [record.id, record.content]));
    expect(runs.map((one) => one.stepStatus === "succeeded")).toEqual(runs.map((one, index) => held.get(one.recordId) === [ACME, GLOBEX][index]));
    expect(runs.filter((one) => one.stepStatus === "succeeded").length).toBeGreaterThanOrEqual(1);
  });

  it("two SqliteMemoryStore objects, two organizations at once, with allowSourceSnapshotDrift: both steps succeed and both records are held", async () => {
    const [seed, a, b] = await sqliteObjects(3);
    const runs = await Promise.all([
      runOn(a!, note(ACME, { orgId: "acme" }), TASK, { allowSourceSnapshotDrift: true }),
      runOn(b!, note(GLOBEX, { orgId: "globex" }), TASK, { allowSourceSnapshotDrift: true })
    ]);
    expect({ steps: runs.map((one) => one.stepStatus), held: await invoices(seed!) })
      .toEqual({ steps: ["succeeded", "succeeded"], held: [["acme", ACME], ["globex", GLOBEX]] });
  });

  it("SqliteMemoryStore: a write through another object between the step's last read and its restore is kept", async () => {
    const [store, other] = await sqliteObjects(2);
    const restore = store!.restoreSnapshot.bind(store);
    let pending = true;
    store!.restoreSnapshot = async (bundle, options) => {
      if (pending) {
        pending = false;
        await other!.put({ scope: "agent", agentId: "agent-a", orgId: "globex", kind: "semantic", content: GLOBEX, tags: [], importance: 0.5 });
      }
      return await restore(bundle, options);
    };
    const run = await runOn(store!, note(ACME, { orgId: "acme" }), TASK, { allowSourceSnapshotDrift: true });
    // At f32e02633 the step succeeded and its restore erased globex's record.
    expect({ step: run.stepStatus, held: await invoices(other!) }).toEqual({ step: "succeeded", held: [["acme", ACME], ["globex", GLOBEX]] });
  });

  it("SqliteMemoryStore: a put by another OS process between the step's last read and its restore is kept", { timeout: 120_000 }, async () => {
    const dir = await scratch();
    const file = path.join(dir, "memory.sqlite");
    const [store] = await sqliteObjects(1, file);
    // core's sqlite.ts as one ES module a child process can import; esbuild is the copy vitest's vite resolves.
    const outfile = path.join(dir, "sqlite.mjs");
    const viteRequire = createRequire(createRequire(createRequire(import.meta.url).resolve("vitest")).resolve("vite"));
    const { buildSync } = viteRequire("esbuild") as { buildSync(options: Record<string, unknown>): unknown };
    buildSync({ entryPoints: [path.join(path.dirname(new URL(import.meta.url).pathname), "sqlite.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
    const script = `
      const { SqliteMemoryStore } = await import(${JSON.stringify(pathToFileURL(outfile).href)});
      const store = await SqliteMemoryStore.open(process.argv[1]);
      await store.put(JSON.parse(process.argv[2]));
      store.close();
    `;
    const globex = { scope: "agent", agentId: "agent-a", orgId: "globex", kind: "semantic", content: GLOBEX, tags: [], importance: 0.5 };
    const restore = store!.restoreSnapshot.bind(store);
    let pending = true;
    store!.restoreSnapshot = async (bundle, options) => {
      if (pending) {
        pending = false;
        // Rejects, with the child's stderr, when it exits non-zero.
        await promisify(execFile)(process.execPath, ["--no-warnings", "--input-type=module", "-e", script, file, JSON.stringify(globex)]);
      }
      return await restore(bundle, options);
    };
    const run = await runOn(store!, note(ACME, { orgId: "acme" }), TASK, { allowSourceSnapshotDrift: true });
    // At f32e02633 the step succeeded and its restore erased the other process's record.
    expect({ step: run.stepStatus, held: await invoices(store!) }).toEqual({ step: "succeeded", held: [["acme", ACME], ["globex", GLOBEX]] });
  });

  it("two FileMemoryStore objects on one file, one through a symlinked directory: every step that reports succeeded holds its record", async () => {
    const base = await scratch();
    const real = path.join(base, "real");
    await mkdir(real);
    await symlink(real, path.join(base, "link"), "dir");
    const file = path.join(real, "memory.json");
    await new FileMemoryStore(file, { embedder: null }).createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
    const runs = await Promise.all([
      runOn(new FileMemoryStore(file, { embedder: null }), note(ACME, { orgId: "acme" })),
      runOn(new FileMemoryStore(path.join(base, "link", "memory.json"), { embedder: null }), note(GLOBEX, { orgId: "globex" }))
    ]);
    // At f32e02633: { succeeded: 2, records: 1 }.
    const held = new Map((await new FileMemoryStore(file, { embedder: null }).list()).map((record) => [record.id, record.content]));
    expect(runs.map((one) => one.stepStatus === "succeeded")).toEqual(runs.map((one, index) => held.get(one.recordId) === [ACME, GLOBEX][index]));
    expect(runs.filter((one) => one.stepStatus === "succeeded").length).toBeGreaterThanOrEqual(1);
  });
});
