import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  InMemoryWorkflowRunStore,
  InMemoryWorkflowStore,
  OmegaRuntime,
  PostgresWorkflowRunStore,
  ProviderRegistry,
  SqliteWorkflowRunStore,
  WorkflowRunClaimError,
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  saveClaimedWorkflowRun,
  workflowRunStoreToolJournal,
  encryptedWorkflowRunStore,
  encryptedWorkflowStore,
  workflowCheckpointKeyRing,
  WorkflowCheckpointEncryptionError,
  type AgentWorkflow,
  type PostgresQueryable,
  type WorkflowRunCreate,
  type WorkflowRunRecord,
  type WorkflowRunStore,
  type WorkflowStore,
  type WorkflowStoreItem
} from "./index.js";

const SECRET = "marker-secret-4c1e9a";

const approvalWorkflow: AgentWorkflow = {
  id: "approval-workflow",
  name: "Approval Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "approval", kind: "approval", label: "Release approval", config: { approvalId: "release", reason: "Approve release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.approval.approved" } }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval" },
    { id: "approval-final", source: "approval", target: "final" }
  ]
};

function runner(): AgentWorkflowRunner {
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) })
  });
}

function keyring(ids: readonly string[], current: string = ids[0]!) {
  const keys: Record<string, Uint8Array> = {};
  for (const id of ids) keys[id] = new Uint8Array(randomBytes(32));
  return { keys, provider: workflowCheckpointKeyRing({ currentKeyId: current, keys }) };
}

async function parkedRun(): Promise<WorkflowRunCreate> {
  const input = { input: `release ${SECRET}` };
  const run = await runner().run(approvalWorkflow, input);
  return { workflow: approvalWorkflow, input, run, streamEvents: [{ type: "note", detail: SECRET }], metadata: { owner: SECRET } };
}

async function caught(action: () => unknown): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

async function codeOf(action: () => unknown): Promise<string | undefined> {
  const error = await caught(action);
  return error instanceof WorkflowCheckpointEncryptionError ? error.code : undefined;
}

function envelopeOf(record: WorkflowRunRecord): Record<string, unknown> {
  return (record.metadata as { omegaEncrypted: Record<string, unknown> }).omegaEncrypted;
}

function storeEnvelopeOf(item: WorkflowStoreItem): Record<string, unknown> {
  return (item.value as { omegaEncrypted: Record<string, unknown> }).omegaEncrypted;
}

async function resave(
  inner: WorkflowRunStore,
  record: WorkflowRunRecord,
  change: { envelope?: Record<string, unknown>; status?: "failed"; run?: Partial<WorkflowRunRecord["run"]> }
): Promise<void> {
  await inner.save({
    workflow: record.workflow,
    input: record.input,
    run: { ...record.run, ...change.run, ...(change.status === undefined ? {} : { status: change.status }) },
    streamEvents: record.streamEvents,
    createdAt: record.createdAt,
    metadata: change.envelope === undefined ? record.metadata ?? {} : { omegaEncrypted: change.envelope }
  });
}

// Seals `plaintext` as the module does, under an authenticated header the test chooses.
function sealUnder(key: Uint8Array, keyId: string, header: string, plaintext: string): { v: number; alg: string; kid: string; iv: string; tag: string; ct: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(header, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { v: 1, alg: "A256GCM", kid: keyId, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}

function errorText(error: unknown): string {
  return `${(error as Error).message} ${JSON.stringify(error)} ${String((error as Error).stack)}`;
}

type PostgresRow = { status: string; createdAt: string; record: unknown };

// The smallest client PostgresWorkflowRunStore needs with createTable: false: one row per run, with the clear status and
// created_at columns beside the record. The full fake is FakeQuery in postgres-workflow-run-store.test.ts.
function fakePostgres(): { readonly client: PostgresQueryable; readonly rows: Map<string, PostgresRow> } {
  const rows = new Map<string, PostgresRow>();
  const table = '"public"."omega_workflow_runs"';
  const select = `SELECT record FROM ${table}`;
  const client: PostgresQueryable = {
    async query(text: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
      if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text === "SELECT pg_advisory_xact_lock(hashtext($1))") return { rows: [] };
      if (text.startsWith(`INSERT INTO ${table} (id, status, created_at, record) VALUES (`)) {
        // An overwrite must replace created_at too, as the real upsert does.
        if (!text.includes("ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, created_at = EXCLUDED.created_at, record = EXCLUDED.record")) throw new Error("unexpected upsert");
        const [id, status, createdAt, json] = values;
        if (typeof id !== "string" || typeof status !== "string" || typeof createdAt !== "string" || typeof json !== "string") throw new Error("unbound record");
        const record: unknown = JSON.parse(json);
        rows.set(id, { status, createdAt, record });
        return { rows: [] };
      }
      if (text === `${select} WHERE id = $1`) {
        const row = rows.get(String(values[0]));
        return { rows: row === undefined ? [] : [{ record: row.record }] };
      }
      const filtered = text === `${select} WHERE status = $1 ORDER BY created_at, id`;
      if (filtered || text === `${select} ORDER BY created_at, id`) {
        const listed = [...rows.entries()].filter(([, row]) => !filtered || row.status === values[0]);
        listed.sort(([a, x], [b, y]) => x.createdAt.localeCompare(y.createdAt) || a.localeCompare(b));
        return { rows: listed.map(([, row]) => ({ record: row.record })) };
      }
      throw new Error("unexpected SQL");
    }
  };
  return { client, rows };
}

describe("encrypted workflow checkpoints", () => {
  it("the inner run store holds no plaintext input, step output, checkpoint state or metadata", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const { provider } = keyring(["k1"]);
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const saved = await store.save(await parkedRun());
    const stored = (await inner.get(saved.id))!;
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(stored.run.steps).toEqual([]);
    expect(stored.run.checkpoints).toEqual([]);
    expect(stored.streamEvents).toEqual([]);
    expect(Object.keys(stored.metadata ?? {})).toEqual(["omegaEncrypted"]);
    expect(Object.keys(envelopeOf(stored)).sort()).toEqual(["alg", "ct", "iv", "kid", "tag", "v"]);
    expect(envelopeOf(stored)).toMatchObject({ v: 1, alg: "A256GCM", kid: "k1" });
  });

  it("a saved run reads back equal through get and list, with id, status and times from the inner record", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const { provider } = keyring(["k1"]);
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    const saved = await store.save(create);
    const innerRecord = (await inner.get(saved.id))!;
    for (const record of [saved, (await store.get(saved.id))!, (await store.list("waiting"))[0]!]) {
      expect(record.id).toBe(create.run.id);
      expect(record.status).toBe(innerRecord.status);
      expect(record.createdAt).toBe(innerRecord.createdAt);
      expect(record.updatedAt).toBe(innerRecord.updatedAt);
      expect(record.startedAt).toBe(create.run.startedAt);
      expect(record.endedAt).toBe(create.run.endedAt);
      expect(record.workflow).toEqual(approvalWorkflow);
      expect(record.input).toEqual(create.input);
      expect(record.run).toEqual(create.run);
      expect(record.streamEvents).toEqual(create.streamEvents);
      expect(record.metadata).toEqual({ owner: SECRET });
    }
    expect(await store.get("missing-run")).toBeUndefined();
    expect(await store.list("failed")).toEqual([]);
    expect((await store.listOrdered!({ runIds: [saved.id, "missing-run"] })).map((row) => row.id)).toEqual([saved.id]);
  });

  it("a waiting run resumes from a checkpoint read through the encrypted store", async () => {
    const { provider } = keyring(["k1"]);
    const store = encryptedWorkflowRunStore(new InMemoryWorkflowRunStore(), { keys: provider });
    const create = await parkedRun();
    await store.save(create);
    const record = (await store.get(create.run.id))!;
    const resumed = await runner().resume(record.workflow, {
      ...record.input, metadata: { workflowApprovals: { release: true } }
    }, { checkpoint: record.run.checkpoints.at(-1)!, previousSteps: record.run.steps });
    expect(resumed.status).toBe("succeeded");
  });

  it("claimWaitingWorkflowRun and saveClaimedWorkflowRun work over the encrypted store", async () => {
    const { provider } = keyring(["k1"]);
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    await store.save(create);
    const claim = await claimWaitingWorkflowRun(store, create.run.id, { source: "test" });
    expect(claim.record.status).toBe("waiting");
    expect(JSON.stringify(await inner.get(create.run.id))).not.toContain(claim.claimId);
    const second = await caught(() => claimWaitingWorkflowRun(store, create.run.id));
    expect(second).toBeInstanceOf(WorkflowRunClaimError);
    expect((second as WorkflowRunClaimError).refusal).toBe("already_claimed");
    const resumed = await runner().resume(claim.record.workflow, {
      ...claim.record.input, metadata: { workflowApprovals: { release: true } }
    }, { checkpoint: claim.record.run.checkpoints.at(-1)!, previousSteps: claim.record.run.steps });
    const saved = await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({ record: claim.record, workflow: claim.record.workflow, input: claim.record.input, run: resumed, checkpointId: claim.record.run.checkpoints.at(-1)!.id, source: "test" }), claim.claimId);
    expect(saved.status).toBe("succeeded");
    expect((await store.get(create.run.id))!.status).toBe("succeeded");
    expect(JSON.stringify(await inner.get(create.run.id))).not.toContain(SECRET);
  });

  it("a wrong key fails with decrypt_failed and the error carries no plaintext, key bytes or crypto message", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const writer = keyring(["k1"]);
    const create = await parkedRun();
    await encryptedWorkflowRunStore(inner, { keys: writer.provider }).save(create);
    const other = keyring(["k1"]);
    const reader = encryptedWorkflowRunStore(inner, { keys: other.provider });
    const error = await caught(() => reader.get(create.run.id));
    expect(error).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect((error as WorkflowCheckpointEncryptionError).code).toBe("decrypt_failed");
    const text = `${(error as Error).message} ${JSON.stringify(error)} ${String((error as Error).stack)}`;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(Buffer.from(writer.keys.k1!).toString("hex"));
    expect(text).not.toContain(Buffer.from(other.keys.k1!).toString("base64"));
    expect(text).not.toMatch(/unsupported state|authenticate|openssl|gcm/i);
    expect((error as Error).cause).toBeUndefined();
  });

  it("tampered ciphertext, iv, tag or clear status fails with decrypt_failed", async () => {
    const { provider } = keyring(["k1"]);
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    await store.save(create);
    const original = (await inner.get(create.run.id))!;
    const flip = (value: unknown): string => {
      const bytes = Buffer.from(String(value), "base64");
      bytes[0] = bytes[0]! ^ 1;
      return bytes.toString("base64");
    };
    for (const field of ["ct", "iv", "tag"]) {
      await resave(inner, original, { envelope: { ...envelopeOf(original), [field]: flip(envelopeOf(original)[field]) } });
      expect(await codeOf(() => store.get(create.run.id)), field).toBe("decrypt_failed");
    }
    await resave(inner, original, {});
    expect((await store.get(create.run.id))!.run.id).toBe(create.run.id);
    await resave(inner, original, { status: "failed" });
    expect(await codeOf(() => store.get(create.run.id))).toBe("decrypt_failed");
    await resave(inner, original, { envelope: { ...envelopeOf(original), iv: "AAAA" } });
    expect(await codeOf(() => store.get(create.run.id))).toBe("malformed_envelope");
    await resave(inner, original, { envelope: { ...envelopeOf(original), ct: "not base64!" } });
    expect(await codeOf(() => store.get(create.run.id))).toBe("malformed_envelope");
  });

  it("the run and store headers bind the cipher name: a row sealed under another cipher name fails with decrypt_failed and returns no plaintext", async () => {
    const { keys, provider } = keyring(["k1"]);
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    await store.save(create);
    const opened = (await store.get(create.run.id))!;
    const original = (await inner.get(create.run.id))!;
    const plaintext = JSON.stringify({ workflow: opened.workflow, input: opened.input, run: opened.run, streamEvents: opened.streamEvents, metadata: opened.metadata ?? null });
    const runHeader = (cipher: string): string => JSON.stringify([
      "omega.workflow-run", 1, cipher, "k1", original.id, original.workflowId, original.traceId, original.status, original.createdAt, original.startedAt, original.endedAt
    ]);
    await resave(inner, original, { envelope: sealUnder(keys.k1!, "k1", runHeader("aes-256-gcm"), plaintext) });
    expect((await store.get(create.run.id))!.input).toEqual(create.input);
    await resave(inner, original, { envelope: sealUnder(keys.k1!, "k1", runHeader("aes-128-gcm"), plaintext) });
    const runError = await caught(() => store.get(create.run.id));
    expect(runError).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect((runError as WorkflowCheckpointEncryptionError).code).toBe("decrypt_failed");
    expect(errorText(runError)).not.toContain(SECRET);
    expect(await codeOf(() => store.list())).toBe("decrypt_failed");
    // The envelope names one algorithm; any other name is refused before decryption.
    await resave(inner, original, { envelope: { ...envelopeOf(original), alg: "A128GCM" } });
    expect(await codeOf(() => store.get(create.run.id))).toBe("malformed_envelope");

    const items = new InMemoryWorkflowStore();
    const values = encryptedWorkflowStore(items, { keys: provider });
    // A put without ttlSeconds binds the inner-default expiry marker last in the header and carries it as `exp`.
    const storeHeader = (cipher: string): string => JSON.stringify(["omega.workflow-store", 1, cipher, "k1", ["team", "a"], "item", "inner-default"]);
    const value = JSON.stringify({ note: SECRET });
    await items.put(["team", "a"], "item", { omegaEncrypted: { ...sealUnder(keys.k1!, "k1", storeHeader("aes-256-gcm"), value), exp: "inner-default" } });
    expect((await values.get(["team", "a"], "item"))!.value).toEqual({ note: SECRET });
    await items.put(["team", "a"], "item", { omegaEncrypted: { ...sealUnder(keys.k1!, "k1", storeHeader("aes-128-gcm"), value), exp: "inner-default" } });
    const storeError = await caught(() => values.get(["team", "a"], "item"));
    expect(storeError).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect((storeError as WorkflowCheckpointEncryptionError).code).toBe("decrypt_failed");
    expect(errorText(storeError)).not.toContain(SECRET);
    expect(await codeOf(() => values.search(["team"]))).toBe("decrypt_failed");
  });

  it("a changed clear createdAt fails the read with decrypt_failed and returns no plaintext", async () => {
    const { provider } = keyring(["k1"]);
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    await store.save({ ...create, createdAt: "2026-01-02T03:04:05.000Z" });
    const original = (await inner.get(create.run.id))!;
    expect(original.createdAt).toBe("2026-01-02T03:04:05.000Z");
    await resave(inner, { ...original, createdAt: "2025-01-02T03:04:05.000Z" }, {});
    const error = await caught(() => store.get(create.run.id));
    expect(error).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect((error as WorkflowCheckpointEncryptionError).code).toBe("decrypt_failed");
    expect(errorText(error)).not.toContain(SECRET);
    expect(await codeOf(() => store.list())).toBe("decrypt_failed");
    await resave(inner, original, {});
    expect((await store.get(create.run.id))!.createdAt).toBe("2026-01-02T03:04:05.000Z");
  });

  it("each bound header field changed alone fails the read with decrypt_failed and returns no plaintext", async () => {
    const { provider } = keyring(["k1"]);
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    await store.save(create);
    const original = (await inner.get(create.run.id))!;
    await resave(inner, original, {});
    expect((await store.get(original.id))!.input).toEqual(create.input);
    const moved = "2020-01-02T03:04:05.000Z";
    const runRows: Array<[string, Partial<WorkflowRunRecord["run"]>]> = [
      ["id", { id: `${original.id}-moved` }],
      ["workflowId", { workflowId: `${original.workflowId}-other` }],
      ["traceId", { traceId: `${original.traceId}-other` }],
      ["status", { status: "failed" }],
      ["startedAt", { startedAt: moved }],
      ["endedAt", { endedAt: moved }]
    ];
    const bound = ["id", "workflowId", "traceId", "status", "createdAt", "startedAt", "endedAt"] as const;
    for (const [field, patch] of runRows) {
      await resave(inner, original, { run: patch });
      // A changed id stores the row under the new id, so read it there.
      const id = patch.id ?? original.id;
      const changed = (await inner.get(id))!;
      // Exactly one clear field of the inner record differs from the sealed row (updatedAt is rewritten by every save).
      expect(bound.filter((name) => changed[name] !== original[name]), field).toEqual([field]);
      const error = await caught(() => store.get(id));
      expect(error, field).toBeInstanceOf(WorkflowCheckpointEncryptionError);
      expect((error as WorkflowCheckpointEncryptionError).code, field).toBe("decrypt_failed");
      expect(errorText(error), field).not.toContain(SECRET);
    }

    const items = new InMemoryWorkflowStore();
    const values = encryptedWorkflowStore(items, { keys: provider });
    await values.put(["team", "a"], "item", { note: SECRET });
    const sealed = (await items.get(["team", "a"], "item"))!.value;
    const storeRows: Array<[string, readonly string[], string]> = [
      ["another key in the same namespace", ["team", "a"], "other"],
      ["another namespace", ["team", "b"], "item"]
    ];
    for (const [label, namespace, key] of storeRows) {
      await items.put(namespace, key, sealed);
      const error = await caught(() => values.get(namespace, key));
      expect(error, label).toBeInstanceOf(WorkflowCheckpointEncryptionError);
      expect((error as WorkflowCheckpointEncryptionError).code, label).toBe("decrypt_failed");
      expect(errorText(error), label).not.toContain(SECRET);
    }
    expect((await values.get(["team", "a"], "item"))!.value).toEqual({ note: SECRET });
  });

  it("a supplied or omitted createdAt is sealed and read back through save, saveIf and saveIfOwned on the in-memory and SQLite stores", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-enc-created-"));
    const sqlite = await SqliteWorkflowRunStore.open(path.join(dir, "runs.sqlite"), { workflowRunOwnershipGuard: () => undefined });
    try {
      const { provider } = keyring(["k1"]);
      const memory = new InMemoryWorkflowRunStore();
      // What the in-memory store was given: the wrapper hands it a createdAt on every write.
      const received: Array<string | undefined> = [];
      const recorded = (build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined) => (current: WorkflowRunRecord | undefined) => {
        const input = build(current);
        received.push(input?.createdAt);
        return input;
      };
      const memoryInner: WorkflowRunStore = {
        save: (input) => {
          received.push(input.createdAt);
          return memory.save(input);
        },
        get: (id) => memory.get(id),
        list: (status) => memory.list(status),
        saveIf: (id, build) => memory.saveIf(id, recorded(build)),
        saveIfOwned: (id, _owner, build) => memory.saveIf(id, recorded(build))
      };
      const at = "2026-01-02T03:04:05.000Z";
      const stores: Array<[string, WorkflowRunStore]> = [["memory", memoryInner], ["sqlite", sqlite]];
      for (const [name, inner] of stores) {
        const store = encryptedWorkflowRunStore(inner, { keys: provider });
        const first = await parkedRun();
        const second = await parkedRun();
        const again = (createdAt: string | undefined) => (current: WorkflowRunRecord | undefined): WorkflowRunCreate => ({
          workflow: current!.workflow, input: current!.input, run: current!.run, ...(createdAt === undefined ? {} : { createdAt })
        });
        const writes: Array<[string, () => Promise<WorkflowRunRecord | undefined>, string | undefined]> = [
          ["save supplied", () => store.save({ ...first, createdAt: at }), at],
          ["save omitted", () => store.save(second), undefined],
          ["saveIf supplied", () => store.saveIf!(second.run.id, again(at)), at],
          ["saveIf omitted", () => store.saveIf!(first.run.id, again(undefined)), undefined],
          ["saveIfOwned supplied", () => store.saveIfOwned!(first.run.id, "owner", again(at)), at],
          ["saveIfOwned omitted", () => store.saveIfOwned!(second.run.id, "owner", again(undefined)), undefined]
        ];
        for (const [label, write, expected] of writes) {
          const saved = (await write())!;
          if (expected === undefined) expect(new Date(saved.createdAt).toISOString(), `${name} ${label}`).toBe(saved.createdAt);
          else expect(saved.createdAt, `${name} ${label}`).toBe(expected);
          expect((await inner.get(saved.id))!.createdAt, `${name} ${label}`).toBe(saved.createdAt);
          const read = (await store.get(saved.id))!;
          expect(read.createdAt, `${name} ${label}`).toBe(saved.createdAt);
          expect(read.input, `${name} ${label}`).toEqual(saved.id === first.run.id ? first.input : second.input);
        }
      }
      expect(received.length).toBe(6);
      for (const value of received) expect(typeof value).toBe("string");
    } finally {
      sqlite.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a supplied or omitted createdAt round-trips through save and saveIf on the Postgres store", async () => {
    const { provider } = keyring(["k1"]);
    const postgres = fakePostgres();
    const inner = new PostgresWorkflowRunStore({ client: postgres.client, createTable: false });
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    // PostgresWorkflowRunStore has an owner-conditional save, so the wrapper forwards it (encrypting the record it builds).
    expect(typeof store.saveIfOwned).toBe("function");
    const first = await parkedRun();
    const second = await parkedRun();
    const at = "2026-01-02T03:04:05.000Z";
    const again = (createdAt: string | undefined) => (current: WorkflowRunRecord | undefined): WorkflowRunCreate => ({
      workflow: current!.workflow, input: current!.input, run: current!.run, ...(createdAt === undefined ? {} : { createdAt })
    });
    const writes: Array<[string, () => Promise<WorkflowRunRecord | undefined>, string | undefined]> = [
      ["save supplied", () => store.save({ ...first, createdAt: at }), at],
      ["save omitted", () => store.save(second), undefined],
      ["saveIf supplied", () => store.saveIf!(second.run.id, again(at)), at],
      ["saveIf omitted", () => store.saveIf!(first.run.id, again(undefined)), undefined]
    ];
    for (const [label, write, expected] of writes) {
      const saved = (await write())!;
      if (expected === undefined) expect(new Date(saved.createdAt).toISOString(), label).toBe(saved.createdAt);
      else expect(saved.createdAt, label).toBe(expected);
      expect(postgres.rows.get(saved.id)!.createdAt, label).toBe(saved.createdAt);
      expect((await inner.get(saved.id))!.createdAt, label).toBe(saved.createdAt);
      const read = (await store.get(saved.id))!;
      expect(read.createdAt, label).toBe(saved.createdAt);
      expect(read.input, label).toEqual(saved.id === first.run.id ? first.input : second.input);
    }
    expect(JSON.stringify([...postgres.rows.values()])).not.toContain(SECRET);
  });

  it("saveIfOwned on the Postgres store writes the encrypted envelope and get() decrypts it", async () => {
    const { provider } = keyring(["k1"]);
    const postgres = fakePostgres();
    const owners: unknown[] = [];
    // The ownership guard runs on the save's own connection; this one records the owner it was asked about and allows.
    const inner = new PostgresWorkflowRunStore({
      client: postgres.client,
      createTable: false,
      workflowRunOwnershipGuard: async (_client, _id, expectedOwner) => { owners.push(expectedOwner); }
    });
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const parked = await parkedRun();
    await store.save(parked);
    const changed = { input: `changed ${SECRET}` };
    const build = (current: WorkflowRunRecord | undefined): WorkflowRunCreate => ({
      workflow: current!.workflow, input: changed, run: current!.run, ...(current!.metadata === undefined ? {} : { metadata: current!.metadata })
    });

    const saved = await store.saveIfOwned!(parked.run.id, "owner-a", build);
    expect(saved!.input).toEqual(changed);
    expect(owners).toEqual(["owner-a"]);
    const row = postgres.rows.get(parked.run.id)!;
    expect(Object.keys(envelopeOf(row.record as WorkflowRunRecord)).sort()).toEqual(["alg", "ct", "iv", "kid", "tag", "v"]);
    expect(envelopeOf(row.record as WorkflowRunRecord)).toMatchObject({ v: 1, alg: "A256GCM", kid: "k1" });
    expect(JSON.stringify(postgres.rows.get(parked.run.id))).not.toContain(SECRET);
    expect((await store.get(parked.run.id))!.input).toEqual(changed);

    // Guard: the inner store's own saveIfOwned, called directly, leaves the marker in the row, so the check above
    // would catch a wrapper that forwarded saveIfOwned unencrypted.
    await inner.saveIfOwned!(parked.run.id, "owner-a", (current) => ({
      workflow: parked.workflow, input: changed, run: parked.run, ...(current?.metadata === undefined ? {} : { metadata: current.metadata })
    }));
    expect(JSON.stringify(postgres.rows.get(parked.run.id))).toContain(SECRET);
  });

  it("list filters on the authenticated status, not the inner store's clear column", async () => {
    const { provider } = keyring(["k1"]);
    // Postgres filters on its own status column and returns the record beside it, so the column can differ from the
    // authenticated status in the record.
    const postgres = fakePostgres();
    const store = encryptedWorkflowRunStore(new PostgresWorkflowRunStore({ client: postgres.client, createTable: false }), { keys: provider });
    const kept = await parkedRun();
    const edited = await parkedRun();
    await store.save(kept);
    await store.save(edited);
    postgres.rows.get(edited.run.id)!.status = "succeeded";
    const succeeded = await store.list("succeeded");
    expect(succeeded).toEqual([]);
    expect(JSON.stringify(succeeded)).not.toContain(SECRET);
    // The wrapper drops a row the inner filter wrongly returns; it cannot add back a row the inner filter left out.
    expect((await store.list("waiting")).map((record) => record.id)).toEqual([kept.run.id]);
    expect((await store.list()).map((record) => [record.id, record.status]).sort()).toEqual([[kept.run.id, "waiting"], [edited.run.id, "waiting"]].sort());
    expect((await store.get(edited.run.id))!.status).toBe("waiting");

    // In the in-memory store the filtered status is the bound one, so editing it fails the read instead.
    const memory = new InMemoryWorkflowRunStore();
    const wrapped = encryptedWorkflowRunStore(memory, { keys: provider });
    await wrapped.save(kept);
    const original = (await memory.get(kept.run.id))!;
    await resave(memory, original, { run: { status: "succeeded" } });
    expect((await memory.list("succeeded")).map((record) => record.id)).toEqual([kept.run.id]);
    const error = await caught(() => wrapped.list("succeeded"));
    expect(error).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect((error as WorkflowCheckpointEncryptionError).code).toBe("decrypt_failed");
    expect(errorText(error)).not.toContain(SECRET);
  });

  it("a store item's bound expiry: a changed exp fails the read with decrypt_failed and returns no plaintext", async () => {
    const { provider } = keyring(["k1"]);
    const items = new InMemoryWorkflowStore();
    const values = encryptedWorkflowStore(items, { keys: provider });
    const before = Date.now();
    await values.put(["team", "a"], "item", { note: SECRET }, { ttlSeconds: 3600 });
    const sealed = (await items.get(["team", "a"], "item"))!.value;
    const envelope = storeEnvelopeOf((await items.get(["team", "a"], "item"))!);
    // The envelope carries the bound expiry as integer epoch milliseconds.
    expect(typeof envelope.exp).toBe("number");
    const exp = envelope.exp as number;
    expect(Number.isSafeInteger(exp)).toBe(true);
    expect(exp).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect((await values.get(["team", "a"], "item"))!.value).toEqual({ note: SECRET });
    // A later, a slightly earlier and a passed time each fail authentication; a passed one is not read as absent.
    const changed: Array<[string, number]> = [["later", exp + 86_400_000], ["earlier", exp - 1], ["passed", 0]];
    for (const [label, other] of changed) {
      await items.put(["team", "a"], "item", { omegaEncrypted: { ...envelope, exp: other } } as never);
      const error = await caught(() => values.get(["team", "a"], "item"));
      expect(error, label).toBeInstanceOf(WorkflowCheckpointEncryptionError);
      expect((error as WorkflowCheckpointEncryptionError).code, label).toBe("decrypt_failed");
      expect(errorText(error), label).not.toContain(SECRET);
      expect(await codeOf(() => values.search(["team"])), label).toBe("decrypt_failed");
    }
    // An exp that is not an integer, null or the inner-default marker, or no exp at all, is malformed.
    const malformed: Array<[string, unknown]> = [["fraction", exp + 0.5], ["other string", "later"], ["empty string", ""], ["boolean", true], ["object", { at: exp }]];
    for (const [label, other] of malformed) {
      await items.put(["team", "a"], "item", { omegaEncrypted: { ...envelope, exp: other } } as never);
      expect(await codeOf(() => values.get(["team", "a"], "item")), label).toBe("malformed_envelope");
    }
    const { exp: _exp, ...withoutExp } = envelope;
    await items.put(["team", "a"], "item", { omegaEncrypted: withoutExp } as never);
    expect(await codeOf(() => values.get(["team", "a"], "item")), "missing").toBe("malformed_envelope");
    await items.put(["team", "a"], "item", sealed);
    expect((await values.get(["team", "a"], "item"))!.value).toEqual({ note: SECRET });
  });

  it("a store item past its bound expiry reads as absent even when the inner store still returns it", async () => {
    const start = Date.UTC(2026, 0, 2, 3, 4, 5);
    // Only Date is faked: the wrapper reads Date.now(), and the inner store keeps its own clock at the write time.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    try {
      const { provider } = keyring(["k1"]);
      const items = new InMemoryWorkflowStore({ now: () => start });
      const seen: unknown[] = [];
      const recording: WorkflowStore = {
        put: (namespace, key, value, options) => {
          seen.push(options);
          return items.put(namespace, key, value, options);
        },
        get: (namespace, key) => items.get(namespace, key),
        delete: (namespace, key) => items.delete(namespace, key),
        search: (prefix, options) => items.search(prefix, options),
        listNamespaces: (options) => items.listNamespaces(options)
      };
      const values = encryptedWorkflowStore(recording, { keys: provider });
      await values.put(["team", "a"], "short", { note: SECRET }, { ttlSeconds: 60 });
      await values.put(["team", "a"], "kept", { note: "kept" }, { ttlSeconds: null });
      await values.put(["team", "a"], "default", { note: "default" });
      // The inner store receives the put options unchanged.
      expect(seen.length).toBe(3);
      expect(seen[0]).toEqual({ ttlSeconds: 60 });
      expect(seen[1]).toEqual({ ttlSeconds: null });
      expect(seen[2]).toBeUndefined();
      expect((await values.get(["team", "a"], "short"))!.value).toEqual({ note: SECRET });
      vi.setSystemTime(start + 59_999);
      expect((await values.get(["team", "a"], "short"))!.value).toEqual({ note: SECRET });
      expect((await values.search(["team"])).map((item) => item.key).sort()).toEqual(["default", "kept", "short"]);
      vi.setSystemTime(start + 60_000);
      // The inner store's clear expiry has not passed on its clock, so it still returns the item.
      expect(await items.get(["team", "a"], "short")).toBeDefined();
      expect((await items.search(["team"])).length).toBe(3);
      expect(await values.get(["team", "a"], "short")).toBeUndefined();
      const found = await values.search(["team"]);
      expect(found.map((item) => item.key).sort()).toEqual(["default", "kept"]);
      expect(JSON.stringify(found)).not.toContain(SECRET);
      vi.setSystemTime(start + 365 * 86_400_000);
      expect((await values.get(["team", "a"], "kept"))!.value).toEqual({ note: "kept" });
      expect((await values.get(["team", "a"], "default"))!.value).toEqual({ note: "default" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the three expiry modes bind distinct values: switching an item from a bound expiry to the inner default or to no expiry fails with decrypt_failed", async () => {
    const { provider } = keyring(["k1"]);
    const items = new InMemoryWorkflowStore();
    const values = encryptedWorkflowStore(items, { keys: provider });
    const modes: Array<[string, { ttlSeconds: number | null } | undefined]> = [["bound", { ttlSeconds: 3600 }], ["none", { ttlSeconds: null }], ["inner-default", undefined]];
    const envelopes = new Map<string, Record<string, unknown>>();
    for (const [mode, putOptions] of modes) {
      await values.put(["team", "a"], mode, { note: SECRET }, putOptions);
      envelopes.set(mode, storeEnvelopeOf((await items.get(["team", "a"], mode))!));
      expect((await values.get(["team", "a"], mode))!.value, mode).toEqual({ note: SECRET });
    }
    expect(typeof envelopes.get("bound")!.exp).toBe("number");
    expect(envelopes.get("none")!.exp).toBeNull();
    expect(envelopes.get("inner-default")!.exp).toBe("inner-default");
    const switches: Array<[string, string]> = [
      ["bound", "inner-default"], ["bound", "none"], ["none", "inner-default"], ["none", "bound"], ["inner-default", "none"], ["inner-default", "bound"]
    ];
    for (const [from, to] of switches) {
      const label = `${from} -> ${to}`;
      // The same sealed envelope, with only its clear exp set to the other mode's value.
      await items.put(["team", "a"], from, { omegaEncrypted: { ...envelopes.get(from)!, exp: envelopes.get(to)!.exp } } as never);
      const error = await caught(() => values.get(["team", "a"], from));
      expect(error, label).toBeInstanceOf(WorkflowCheckpointEncryptionError);
      expect((error as WorkflowCheckpointEncryptionError).code, label).toBe("decrypt_failed");
      expect(errorText(error), label).not.toContain(SECRET);
      await items.put(["team", "a"], from, { omegaEncrypted: envelopes.get(from)! } as never);
      expect((await values.get(["team", "a"], from))!.value, label).toEqual({ note: SECRET });
    }
  });

  it("after rotation, old records decrypt with the old key id and new writes use the new key id", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const keys: Record<string, Uint8Array> = { k1: new Uint8Array(randomBytes(32)), k2: new Uint8Array(randomBytes(32)) };
    const before = encryptedWorkflowRunStore(inner, { keys: workflowCheckpointKeyRing({ currentKeyId: "k1", keys }) });
    const after = encryptedWorkflowRunStore(inner, { keys: workflowCheckpointKeyRing({ currentKeyId: "k2", keys }) });
    const oldRun = await parkedRun();
    await before.save(oldRun);
    const newRun = await parkedRun();
    await after.save(newRun);
    expect(envelopeOf((await inner.get(oldRun.run.id))!).kid).toBe("k1");
    expect(envelopeOf((await inner.get(newRun.run.id))!).kid).toBe("k2");
    expect((await after.get(oldRun.run.id))!.input).toEqual(oldRun.input);
    // saveIf re-encrypts the old record under the current key.
    await after.saveIf!(oldRun.run.id, (current) => ({ workflow: current!.workflow, input: current!.input, run: current!.run, createdAt: current!.createdAt }));
    expect(envelopeOf((await inner.get(oldRun.run.id))!).kid).toBe("k2");
    expect((await after.list()).map((record) => record.id).sort()).toEqual([oldRun.run.id, newRun.run.id].sort());
  });

  it("a retired key id fails with unknown_key", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const old = keyring(["k1"]);
    const create = await parkedRun();
    await encryptedWorkflowRunStore(inner, { keys: old.provider }).save(create);
    const retired = encryptedWorkflowRunStore(inner, { keys: keyring(["k2"]).provider });
    expect(await codeOf(() => retired.get(create.run.id))).toBe("unknown_key");
    expect(await codeOf(() => retired.saveIf!(create.run.id, () => undefined))).toBe("unknown_key");
  });

  it("a plaintext record is refused with plaintext_record unless allowPlaintextReads is true", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const create = await parkedRun();
    await inner.save(create);
    const { provider } = keyring(["k1"]);
    const strict = encryptedWorkflowRunStore(inner, { keys: provider });
    expect(await codeOf(() => strict.get(create.run.id))).toBe("plaintext_record");
    expect(await codeOf(() => strict.list())).toBe("plaintext_record");
    const lenient = encryptedWorkflowRunStore(inner, { keys: provider, allowPlaintextReads: true });
    expect((await lenient.get(create.run.id))!.input).toEqual(create.input);
    expect((await lenient.list()).length).toBe(1);
  });

  it("file and sqlite stores hold no plaintext on disk", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-enc-ckpt-"));
    try {
      const { provider } = keyring(["k1"]);
      const file = encryptedWorkflowRunStore(new FileWorkflowRunStore(path.join(dir, "runs.json")), { keys: provider });
      const sqlite = await SqliteWorkflowRunStore.open(path.join(dir, "runs.sqlite"));
      const sqliteEncrypted = encryptedWorkflowRunStore(sqlite, { keys: provider });
      const create = await parkedRun();
      await file.save(create);
      await sqliteEncrypted.save(create);
      expect((await sqliteEncrypted.get(create.run.id))!.input).toEqual(create.input);
      expect((await file.get(create.run.id))!.input).toEqual(create.input);
      const claim = await claimWaitingWorkflowRun(sqliteEncrypted, create.run.id);
      expect(claim.record.run.id).toBe(create.run.id);
      sqlite.close();
      expect(workflowRunStoreToolJournal(sqliteEncrypted, create.run.id)).toBeUndefined();
      expect(workflowRunStoreToolJournal(file, create.run.id)).toBeUndefined();
      const names = await readdir(dir);
      expect(names.length).toBeGreaterThanOrEqual(2);
      for (const name of names) {
        const bytes = await readFile(path.join(dir, name));
        expect(bytes.includes(SECRET), name).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("encryptedWorkflowStore round-trips values, refuses a search filter, and refuses an oversized value with too_large", async () => {
    const inner = new InMemoryWorkflowStore();
    const { provider } = keyring(["k1"]);
    const store = encryptedWorkflowStore(inner, { keys: provider });
    await store.put(["team", "a"], "item", { note: SECRET, n: 3 });
    const raw = (await inner.get(["team", "a"], "item"))!;
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    expect(Object.keys(raw.value)).toEqual(["omegaEncrypted"]);
    const got = (await store.get(["team", "a"], "item"))!;
    expect(got.value).toEqual({ note: SECRET, n: 3 });
    expect(got.namespace).toEqual(["team", "a"]);
    expect((await store.search(["team"])).map((item) => item.value)).toEqual([{ note: SECRET, n: 3 }]);
    expect(await codeOf(() => store.search(["team"], { filter: { n: 3 } }))).toBe("unsupported_query");
    expect(await store.listNamespaces()).toEqual([["team", "a"]]);
    expect(await codeOf(() => store.put(["team", "a"], "big", { text: "x".repeat(47_000) }))).toBe("too_large");
    expect(await inner.get(["team", "a"], "big")).toBeUndefined();
    const cyclic: Record<string, unknown> = { secretField: SECRET };
    cyclic.self = cyclic;
    const cycleError = await caught(() => store.put(["team", "a"], "cycle", cyclic as never));
    expect((cycleError as WorkflowCheckpointEncryptionError).code).toBe("invalid_option");
    expect((cycleError as Error).message).not.toContain("secretField");
    // The same ciphertext moved to another namespace does not decrypt.
    await inner.put(["team", "b"], "item", raw.value);
    expect(await codeOf(() => store.get(["team", "b"], "item"))).toBe("decrypt_failed");
    await store.delete(["team", "a"], "item");
    expect(await store.get(["team", "a"], "item")).toBeUndefined();
    const plain = new InMemoryWorkflowStore();
    await plain.put(["p"], "k", { a: 1 });
    expect(await codeOf(() => encryptedWorkflowStore(plain, { keys: provider }).get(["p"], "k"))).toBe("plaintext_record");
    expect((await encryptedWorkflowStore(plain, { keys: provider, allowPlaintextReads: true }).get(["p"], "k"))!.value).toEqual({ a: 1 });
  });

  it("encryptedWorkflowStore put refuses an array, a Date, an accessor and a value over 64 KiB, and writes nothing", async () => {
    const inner = new InMemoryWorkflowStore();
    const { provider } = keyring(["k1"]);
    const store = encryptedWorkflowStore(inner, { keys: provider });
    const accessor = Object.defineProperty({}, "note", { get: () => SECRET, enumerable: true });
    const refused: Array<[string, unknown, string]> = [
      ["array", [1, 2], "invalid_option"],
      ["date", { when: new Date(0) }, "invalid_option"],
      ["accessor", accessor, "invalid_option"],
      ["huge", { text: "x".repeat(70_000) }, "too_large"]
    ];
    for (const [key, value, code] of refused) {
      const error = await caught(() => store.put(["team", "a"], key, value as never));
      expect((error as WorkflowCheckpointEncryptionError).code, key).toBe(code);
      expect((error as Error).message, key).not.toContain(SECRET);
      expect(await inner.get(["team", "a"], key), key).toBeUndefined();
    }
    expect(await store.search(["team"])).toEqual([]);
  });

  it("encryptedWorkflowRunStore refuses a workflow with a callback reducer instead of dropping it", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const { provider } = keyring(["k1"]);
    const store = encryptedWorkflowRunStore(inner, { keys: provider });
    const create = await parkedRun();
    const reducing = {
      ...approvalWorkflow,
      nodes: approvalWorkflow.nodes.map((node) => node.id === "final" ? { ...node, reduce: { total: (current: unknown) => current } } : node)
    } as unknown as AgentWorkflow;
    const error = await caught(() => store.save({ ...create, workflow: reducing }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Callback reducers");
    expect(await inner.get(create.run.id)).toBeUndefined();
  });

  it("a non-boolean allowPlaintextReads throws a TypeError naming the factory and the option, without the value", async () => {
    const odd = "odd-value-77";
    const { provider } = keyring(["k1"]);
    const factories: Array<[string, (options: { keys: typeof provider; allowPlaintextReads?: boolean }) => unknown]> = [
      ["encryptedWorkflowRunStore", (options) => encryptedWorkflowRunStore(new InMemoryWorkflowRunStore(), options)],
      ["encryptedWorkflowStore", (options) => encryptedWorkflowStore(new InMemoryWorkflowStore(), options)]
    ];
    for (const [name, make] of factories) {
      const flag = await caught(() => make({ keys: provider, allowPlaintextReads: odd as unknown as boolean }));
      expect(flag, name).toBeInstanceOf(TypeError);
      expect((flag as Error).message).toBe(`${name}: allowPlaintextReads must be true or false.`);
      expect((flag as Error).message).not.toContain(odd);
      for (const allowPlaintextReads of [undefined, true, false]) {
        expect(() => make({ keys: provider, ...(allowPlaintextReads === undefined ? {} : { allowPlaintextReads }) }), name).not.toThrow();
      }
    }
  });

  it("refuses a key that is not 32 bytes and a bad key id without naming the value", async () => {
    const odd = "odd-value-77";
    const inner = new InMemoryWorkflowRunStore();
    const create = await parkedRun();
    const short = encryptedWorkflowRunStore(inner, { keys: { currentKey: () => ({ keyId: "k1", key: new Uint8Array(31) }), keyFor: () => undefined } });
    expect(await codeOf(() => short.save(create))).toBe("invalid_key");
    const badId = encryptedWorkflowRunStore(inner, { keys: { currentKey: () => ({ keyId: `bad id ${odd}`, key: new Uint8Array(32) }), keyFor: () => undefined } });
    const idError = await caught(() => badId.save(create));
    expect((idError as WorkflowCheckpointEncryptionError).code).toBe("invalid_key");
    expect((idError as Error).message).not.toContain(odd);
    const longId = encryptedWorkflowRunStore(inner, { keys: { currentKey: () => ({ keyId: "k".repeat(65), key: new Uint8Array(32) }), keyFor: () => undefined } });
    expect(await codeOf(() => longId.save(create))).toBe("invalid_key");
    expect((await caught(() => encryptedWorkflowRunStore(inner, {} as never)) as WorkflowCheckpointEncryptionError).code).toBe("invalid_option");
    expect((await caught(() => workflowCheckpointKeyRing({ currentKeyId: "missing", keys: { k1: new Uint8Array(32) } })) as WorkflowCheckpointEncryptionError).code).toBe("invalid_option");
    expect((await caught(() => workflowCheckpointKeyRing({ currentKeyId: "k1", keys: { k1: new Uint8Array(16) } })) as WorkflowCheckpointEncryptionError).code).toBe("invalid_key");
    expect((await caught(() => workflowCheckpointKeyRing({ currentKeyId: "k1", keys: {} })) as WorkflowCheckpointEncryptionError).code).toBe("invalid_option");
  });

  it("encryptedWorkflowRunStore and WorkflowCheckpointEncryptionError are exported from the package root", async () => {
    const root: Record<string, unknown> = { ...(await import("./index.js")) };
    for (const name of ["encryptedWorkflowRunStore", "encryptedWorkflowStore", "workflowCheckpointKeyRing", "WorkflowCheckpointEncryptionError"]) {
      expect(typeof root[name], name).toBe("function");
    }
    expect(Object.isFrozen(root.WORKFLOW_CHECKPOINT_ENCRYPTION_LIMITS)).toBe(true);
  }, 60_000);
});
