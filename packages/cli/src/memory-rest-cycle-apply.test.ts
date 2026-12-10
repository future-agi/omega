import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore, verifiablyDeleteMemory, type MemoryConsolidationPlan, type MemoryRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { fileMemoryStoreConsolidationPort, restCyclePlanMismatches } from "./memory-rest-cycle-apply.js";

let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-port-"));
  storePath = path.join(tmp, "memory.json");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function note(content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { content, scope: "workspace", workspaceId: "acme", kind: "working", importance: 0.3, tags: [] };
}

async function occurrences(file: string, marker: string): Promise<number> {
  return (await readFile(file, "utf8")).split(marker).length - 1;
}

async function run(args: string[]): Promise<{ code: number | void; stdout: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})()
  };
  const code = await memoryCommand(args, io);
  return { code, stdout: chunks.join("") };
}

async function json(args: string[]): Promise<any> {
  return JSON.parse((await run([...args, "--json"])).stdout);
}

describe("the rest-cycle store port writes one record at a time", () => {
  it("20 writes on a 200-record store add 20 record entries, not 20 copies of the store", async () => {
    const store = new FileMemoryStore(storePath);
    // Seed the same records and operation log in one write; only the 20 port writes are under test.
    const fixture = new InMemoryMemoryStore();
    const records: MemoryRecord[] = [];
    for (let index = 0; index < 200; index += 1) {
      records.push(await fixture.put(note(`Working note ${index}: ${"x".repeat(400)}`)));
    }
    await store.importPortableState({ records, blocks: [], links: [], operations: await fixture.listOperations() });
    const sizeBefore = (await readFile(storePath, "utf8")).length;
    const operationsBefore = (await store.listOperations()).length;

    const port = fileMemoryStoreConsolidationPort(store);
    for (const record of records.slice(0, 20)) {
      const written = await port.putRecord({ ...record, kind: "episodic" });
      expect(written.id).toBe(record.id);
    }

    const sizeAfter = (await readFile(storePath, "utf8")).length;
    expect(sizeAfter / sizeBefore).toBeLessThan(1.25);
    const operations = await new FileMemoryStore(storePath).listOperations();
    expect(operations.length - operationsBefore).toBe(20);
    expect(operations.map((operation) => operation.kind)).not.toContain("snapshot.restore");
    const reloaded = await new FileMemoryStore(storePath).list();
    expect(reloaded).toHaveLength(200);
    expect(reloaded.slice(20)).toEqual(records.slice(20));
    expect(reloaded.slice(0, 20).every((record) => record.kind === "episodic")).toBe(true);
  });

  it("after a port write, delete --verify of any record leaves none of its content in the file", async () => {
    const store = new FileMemoryStore(storePath);
    const untouched = await store.put(note("Alice SSN PRIVATE-MARKER-A"));
    const consolidated = await store.put(note("Bob PRIVATE-MARKER-B"));
    await fileMemoryStoreConsolidationPort(store).putRecord({ ...consolidated, kind: "episodic" });

    expect((await verifiablyDeleteMemory(store, untouched.id)).verified).toBe(true);
    expect(await occurrences(storePath, "PRIVATE-MARKER-A")).toBe(0);
    expect((await verifiablyDeleteMemory(store, consolidated.id)).verified).toBe(true);
    expect(await occurrences(storePath, "PRIVATE-MARKER-B")).toBe(0);
  });
});

describe("omega memory rest-cycle --apply, then delete --verify", () => {
  it("erases an applied record completely", async () => {
    const ids: string[] = [];
    for (const content of ["Release branch cut PRIVATE-MARKER-1.", "QA sign-off pending.", "Changelog drafted."]) {
      ids.push((await json(["put", "--store", storePath, "--content", content, "--importance", "0.3", "--workspace-id", "acme", "--kind", "working"])).record.id);
    }
    const pressurePath = path.join(tmp, "pressure.json");
    await json(["consolidation", "pressure", "--store", storePath, "--max-working-memory-age-ms", "0", "--out", pressurePath]);
    const tick = await json(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--apply", "--approved-by", "ops-lead"]);
    expect(tick.applied).toBe(true);

    const erased = await json(["delete", ids[0]!, "--store", storePath, "--verify"]);
    expect(erased.receipt.verified).toBe(true);
    expect(await occurrences(storePath, "PRIVATE-MARKER-1")).toBe(0);
  });
});

describe("omega memory rest-cycle --apply refuses a plan that does not match --store", () => {
  // Three stale working notes make the scheduler call the cycle due.
  const THREE_NOTES = ["Release branch cut.", "QA sign-off pending.", "Changelog drafted."];

  async function storeWithWorkingNotes(file: string, notes: readonly string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const content of notes) {
      ids.push((await json(["put", "--store", file, "--content", content, "--importance", "0.3", "--workspace-id", "acme", "--kind", "working"])).record.id);
    }
    return ids;
  }

  async function pressureFrom(file: string): Promise<string> {
    const pressurePath = path.join(tmp, `pressure-${path.basename(file)}`);
    await json(["consolidation", "pressure", "--store", file, "--max-working-memory-age-ms", "0", "--out", pressurePath]);
    return pressurePath;
  }

  it("a pressure file built from another store changes nothing in this one", async () => {
    const otherIds = await storeWithWorkingNotes(storePath, THREE_NOTES);
    const pressurePath = await pressureFrom(storePath);
    const targetPath = path.join(tmp, "target.json");
    await storeWithWorkingNotes(targetPath, ["An unrelated note.", "Another unrelated note.", "A third one."]);
    const before = await readFile(targetPath, "utf8");

    const { code, stdout } = await run(["rest-cycle", "--pressure", pressurePath, "--store", targetPath, "--apply", "--approved-by", "ops-lead"]);
    expect(code).toBe(2);
    expect(stdout).toContain("does not match the store");
    expect(stdout).toContain(`${otherIds[0]} is not in the store`);
    expect(stdout).toContain("nothing was applied");
    expect(await readFile(targetPath, "utf8")).toBe(before);
  });

  it("a pressure file the store has moved past (already applied) is refused the second time", async () => {
    const ids = await storeWithWorkingNotes(storePath, THREE_NOTES);
    const pressurePath = await pressureFrom(storePath);
    const apply = ["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--apply", "--approved-by", "ops-lead"];
    expect((await json(apply)).applied).toBe(true);
    const afterFirst = await readFile(storePath, "utf8");

    const second = await run(apply);
    expect(second.code).toBe(2);
    expect(second.stdout).toContain(`${ids[0]} is episodic now, not working`);
    expect(await readFile(storePath, "utf8")).toBe(afterFirst);
  });

  it("a dry run (no --apply) is not checked against the store", async () => {
    await storeWithWorkingNotes(storePath, THREE_NOTES);
    const pressurePath = await pressureFrom(storePath);
    const { code } = await run(["rest-cycle", "--pressure", pressurePath, "--store", path.join(tmp, "empty.json")]);
    expect(code).toBe(0);
  });
});

describe("restCyclePlanMismatches", () => {
  const record = (id: string, kind?: MemoryRecord["kind"]): MemoryRecord => ({
    id, content: id, scope: "workspace", workspaceId: "acme", importance: 0.3, tags: [],
    ...(kind !== undefined ? { kind } : {}), createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z"
  });
  const action = (proposedMutation: unknown) => ({ proposedMutation }) as unknown as MemoryConsolidationPlan["actions"][number];
  const plan = (...mutations: unknown[]) => ({ actions: mutations.map(action) }) as unknown as MemoryConsolidationPlan;

  it("names every record the plan expects and the store does not hold as planned", () => {
    const records = [record("a", "working"), record("b"), record("c", "episodic"), record("d", "episodic")];
    expect(restCyclePlanMismatches(plan(
      { kind: "archive_record", recordId: "a", fromKind: "working", targetKind: "episodic" },
      { kind: "archive_record", recordId: "b", fromKind: "working", targetKind: "episodic" },
      { kind: "promote_record_kind", recordId: "c", fromKind: "working", toKind: "semantic" },
      { kind: "prune_record", recordId: "gone", reason: "expired" },
      { kind: "replay_record", recordId: "d", outputArtifactKinds: [] },
      { kind: "add_record", record: record("a") },
      { kind: "add_record", record: record("new") },
      { kind: "refresh_retrieval_index", sourceActionIds: [], recordIds: ["missing"], blockIds: [] }
    ), records)).toEqual([
      "c is episodic now, not working",
      "gone is not in the store",
      "a is already in the store"
    ]);
  });
});
