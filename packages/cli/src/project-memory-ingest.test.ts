/**
 * A document ingest into a project's memory file. A FileMemoryStore whose `put` is the store's own writes all of a document's
 * chunks in one write of its file, and the project's stores inherit that `put`, so the one write goes through the same `load`
 * and `flush` their gates guard. A held file refuses the whole document with nothing written, a store with no project memory
 * refuses it and makes no file, and a file that is only read refuses it at its first chunk. The control: the same held store,
 * once its folder is trusted, takes the document in one write.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, ingestMemoryDocument, type MemoryDocument } from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { MemoryFileHeldError, MemoryFileReadOnlyError } from "./memory-file-problem.js";
import { NoProjectMemory, ProjectMemoryFile, ReadOnlyMemoryFile } from "./project-memory-store.js";
import { ensureMemoryStoreMigrated } from "./user-data-migration.js";

const FACT = "The deploy region is eu-west-3.";
const WORDS =
  "vendor invoice ledger account balance payment order region quarter revenue forecast policy contract renewal clause supplier shipment warehouse audit review approval budget milestone deadline".split(
    " ",
  );
const binding = { scope: "workspace" as const, workspaceId: "w" };
let top: string;
let folder: string;
let file: string;
let env: NodeJS.ProcessEnv;

/** Eight paragraphs of about 70 words: several chunks. */
function handbook(): MemoryDocument {
  const text = Array.from(
    { length: 8 },
    (_, index) =>
      Array.from({ length: 70 }, (_, word) => WORDS[(index * 7 + word * 3) % WORDS.length]).join(
        " ",
      ) + ` section ${index + 1}.`,
  ).join("\n\n");
  return {
    id: "handbook",
    text,
    binding,
    provenance: { sourceUri: "file:///handbook.md", channel: "upload", actor: "user:ana" },
  };
}

type PutInOneWrite = (records: readonly unknown[], opts: unknown) => Promise<unknown>;
/** The one way into a write for new records: `put` hands it one record, the one-write batch every chunk of the document at once. */
const watchPuts = (memory: FileMemoryStore) =>
  vi.spyOn(memory as unknown as { putInOneWrite: PutInOneWrite }, "putInOneWrite");
/** How many times this instance wrote its file. */
const writes = (memory: FileMemoryStore): number =>
  (memory as unknown as { publications: number }).publications;
const trust = (): void => {
  recordDirectoryTrustDecision({
    workspaceRoot: folder,
    decision: "trusted",
    sessionId: "test",
    env,
  });
};

beforeEach(async () => {
  top = mkdtempSync(path.join(tmpdir(), "omega-project-memory-ingest-"));
  folder = path.join(top, "project");
  file = path.join(folder, ".omega", "memory.json");
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  mkdirSync(path.dirname(file), { recursive: true });
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_MEMORY_FILE_ENCRYPTION", undefined);
  env = { ...process.env };
  // A clear-text file of an earlier release, in a folder nobody has trusted: the project's store holds it.
  const earlier = new FileMemoryStore(file, { encryption: false, readLog: false });
  await earlier.put({
    scope: "workspace",
    workspaceId: "w",
    content: FACT,
    tags: [],
    importance: 0.7,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("a document ingest into a project's memory file", () => {
  it("a held file refuses the whole document at its one write, and the file stays as it was", async () => {
    const plain = readFileSync(file, "utf8");
    const memory = new ProjectMemoryFile(file, env);
    const puts = watchPuts(memory);
    // Past the read of the previous generation, so the refusal comes from the one write itself.
    await expect(
      ingestMemoryDocument(handbook(), { store: memory, writeGate: false, skipReplace: true }),
    ).rejects.toThrow(MemoryFileHeldError);
    expect(puts).toHaveBeenCalledTimes(1);
    expect(puts.mock.calls[0]![0].length).toBeGreaterThan(1);
    // As the CLI ingests: the read of the previous generation is refused first.
    await expect(
      ingestMemoryDocument(handbook(), { store: memory, writeGate: false }),
    ).rejects.toThrow(MemoryFileHeldError);
    expect(readFileSync(file, "utf8")).toBe(plain);
    expect(readdirSync(path.dirname(file))).toEqual(["memory.json"]);
  });

  it("the same store takes the document in one write once its folder is trusted", async () => {
    const memory = new ProjectMemoryFile(file, env);
    await expect(memory.list()).rejects.toThrow(MemoryFileHeldError);
    trust();
    expect((await ensureMemoryStoreMigrated(file, { env })).migrated).toBe(true);
    const before = writes(memory);
    const puts = watchPuts(memory);
    const receipt = await ingestMemoryDocument(handbook(), { store: memory, writeGate: false });
    expect(receipt.chunkCount).toBeGreaterThan(1);
    expect(writes(memory) - before).toBe(1);
    expect(puts).toHaveBeenCalledTimes(1);
    expect(puts.mock.calls[0]![0]).toHaveLength(receipt.chunkCount);
    const stored = await memory.list("workspace", { identity: binding });
    expect(stored.map((record) => record.content)).toContain(FACT);
    expect(stored).toHaveLength(receipt.chunkCount + 1);
  });

  it("a store with no project memory refuses the whole document, and makes no file", async () => {
    const none = path.join(folder, ".omega", "none.json");
    const memory = new NoProjectMemory(none);
    const puts = watchPuts(memory);
    await expect(
      ingestMemoryDocument(handbook(), { store: memory, writeGate: false, skipReplace: true }),
    ).rejects.toThrow("Omega has no project memory here");
    expect(puts).toHaveBeenCalledTimes(1);
    expect(puts.mock.calls[0]![0].length).toBeGreaterThan(1);
    await expect(
      ingestMemoryDocument(handbook(), { store: memory, writeGate: false }),
    ).rejects.toThrow("Omega has no project memory here");
    expect(existsSync(none)).toBe(false);
    expect(readdirSync(path.dirname(file))).toEqual(["memory.json"]);
  });

  it("a file that is only read refuses the document at its first chunk, and stays as it was", async () => {
    execFileSync("git", ["init", "-q"], { cwd: folder });
    execFileSync("git", ["add", "-f", ".omega/memory.json"], { cwd: folder });
    const plain = readFileSync(file, "utf8");
    const memory = new ReadOnlyMemoryFile(file);
    const puts = watchPuts(memory);
    await expect(
      ingestMemoryDocument(handbook(), { store: memory, writeGate: false }),
    ).rejects.toThrow(MemoryFileReadOnlyError);
    expect(puts).not.toHaveBeenCalled(); // its own `put` refuses: no one-write batch
    expect(readFileSync(file, "utf8")).toBe(plain);
    expect(readdirSync(path.dirname(file))).toEqual(["memory.json"]);
  });
});
