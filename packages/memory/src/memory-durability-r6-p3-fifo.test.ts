/**
 * R6, R5-P3 follow-up 3: the no-follow store read (`store-file-read.ts`) opened `O_RDONLY | O_NOFOLLOW`, and an open of a FIFO for reading
 * waits for a writer. A FIFO at the document, key file or log name hung the read. The open adds `O_NONBLOCK`: it returns at once, the
 * fstat check sees no regular file, and the read is refused (value-free) well within 2 s.
 * Each case starts a helper process that opens the FIFO for writing after 3 s, so a read that waits is released and the test measures it
 * instead of hanging; the helper is killed afterwards. Needs `mkfifo`; skipped with a message when it is unavailable.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, afterAll, describe, expect, it } from "vitest";
import { createMemoryEventLog } from "./event-log/index.js";
import { createManagedMemoryStore } from "./service/store.js";
import { StoreFileRefusedError } from "./store-file-write.js";
import { FileMemoryStore } from "./stores/memory.js";

const hasMkfifo = (() => { try { execFileSync("mkfifo", ["--version"], { stdio: "ignore" }); return process.platform !== "win32"; } catch { return false; } })();
if (!hasMkfifo) console.warn("memory-durability-r6-p3-fifo: skipped, mkfifo is unavailable on this host");

const dirs: string[] = [];
const helpers: ChildProcess[] = [];
afterEach(() => { for (const child of helpers.splice(0)) child.kill("SIGKILL"); });
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: {} };
const LIMIT_MS = 2000;

function workdir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-r6-p3-fifo-"));
  dirs.push(dir);
  return dir;
}

/** Replace `name` with a FIFO and start the helper that releases a waiting reader after 3 s. */
function fifoAt(name: string): void {
  try { unlinkSync(name); } catch { /* none yet */ }
  execFileSync("mkfifo", ["-m", "600", name]);
  const child = spawn("sh", ["-c", 'sleep 3; exec 3>"$1"', "sh", name], { stdio: "ignore" });
  helpers.push(child);
}

async function timed(run: () => unknown): Promise<{ ms: number; error?: unknown }> {
  const started = Date.now();
  let error: unknown;
  try { await run(); } catch (caught) { error = caught; }
  return { ms: Date.now() - started, error };
}

describe.skipIf(!hasMkfifo)("R6 R5-P3 follow-up 3: a FIFO at a store-file name does not hang a read", () => {
  it("the document name", async () => {
    const dir = workdir(), document = path.join(dir, "memory.json");
    const ana = await new FileMemoryStore(document, { embedder: null, selector: null, encryption: false } as never).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_101" });
    fifoAt(document);
    const result = await timed(() => new FileMemoryStore(document, { embedder: null, selector: null, encryption: false } as never).get(ana.id));
    expect(result.ms, "the read returns within 2 s").toBeLessThan(LIMIT_MS);
    expect(result.error, "the read is refused").toBeInstanceOf(StoreFileRefusedError);
  }, 15_000);

  it("the default key file name", async () => {
    const dir = workdir(), document = path.join(dir, "memory.json");
    const ana = await new FileMemoryStore(document).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_102" });
    fifoAt(`${document}.key`);
    const result = await timed(() => new FileMemoryStore(document).get(ana.id));
    expect(result.ms, "the read returns within 2 s").toBeLessThan(LIMIT_MS);
    expect(result.error, "the read is refused").toBeInstanceOf(StoreFileRefusedError);
  }, 15_000);

  it("the service log name", async () => {
    const root = workdir();
    mkdirSync(path.join(root, "memory-service"));
    fifoAt(path.join(root, "memory-service", "tree.jsonl"));
    const result = await timed(() => createManagedMemoryStore({ rootDir: root }).loadNodeOps());
    expect(result.ms, "the read returns within 2 s").toBeLessThan(LIMIT_MS);
    expect(result.error, "the read is refused").toBeInstanceOf(StoreFileRefusedError);
  }, 15_000);

  it("the event log name", async () => {
    const file = path.join(workdir(), "events.jsonl");
    fifoAt(file);
    const result = await timed(() => createMemoryEventLog({ filePath: file }));
    expect(result.ms, "the read returns within 2 s").toBeLessThan(LIMIT_MS);
    expect(result.error, "the read is refused").toBeInstanceOf(StoreFileRefusedError);
  }, 15_000);
});
