/**
 * R6 durability line, F-E: `omega memory quarantine clear` names its store with --store (the usage says so), and a store path with no memory document is
 * refused. Neither case falls back to a default store, removes a damaged entry, or creates a document or a key. Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TAIL = ".tombstones.json.damaged-";
const BO = "Bo keeps the spare key ERASURE_CANARY_91";

describe("omega memory quarantine clear: --store is required and the document must exist", () => {
  let tmp: string;
  beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-quarantine-r6-")); });
  afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

  async function run(args: string[]): Promise<{ code: number; out: string }> {
    let out = "";
    const io: MemoryCommandIo = { stdout: { write: (chunk: string) => ((out += chunk), true) }, stdin: (async function* () { /* no input */ })() };
    const code = await memoryCommand(args, io);
    return { code, out };
  }
  /** Run with the working directory at `dir` (the CLI resolves a relative default store from it). */
  async function runIn(dir: string, args: string[]): Promise<{ code: number; out: string }> {
    const before = process.cwd();
    process.chdir(dir);
    try { return await run(args); } finally { process.chdir(before); }
  }

  it.each([
    [["quarantine", "clear"], "no flag"],
    [["quarantine", "clear", "--dry-run"], "--dry-run only"]
  ] as [string[], string][])("%j (%s) without --store throws a usage error that names --store, and the default store's damaged entry stays", async (args) => {
    await mkdir(path.join(tmp, ".omega"));
    const damaged = path.join(tmp, ".omega", `memory.json${TAIL}0123456789abcdef`);
    await writeFile(damaged, `{"tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 });
    await expect(runIn(tmp, args), "a clear without --store is refused").rejects.toThrow(/--store/);
    expect(await readdir(path.join(tmp, ".omega")), "nothing is removed and nothing is created").toEqual([path.basename(damaged)]);
  });

  it.each([
    [[], "a clear"],
    [["--dry-run"], "a dry run"]
  ] as [string[], string][])("--store at a path with no document (%#: %s) is refused, the damaged entry stays, and no document or key is created", async (extra) => {
    const store = path.join(tmp, "memory.json");
    const damaged = `${store}${TAIL}fedcba9876543210`;
    await writeFile(damaged, `{"tombstones": [`, { mode: 0o600 });
    let caught: unknown;
    try { await run(["quarantine", "clear", "--store", store, ...extra]); } catch (error) { caught = error; }
    expect(caught, "a store with no document is refused").toBeInstanceOf(Error);
    expect((caught as Error).message, "the refusal holds no path").not.toContain(tmp);
    expect(await readdir(tmp), "no document and no key are created, and the damaged entry stays").toEqual([path.basename(damaged)]);
  });
});
