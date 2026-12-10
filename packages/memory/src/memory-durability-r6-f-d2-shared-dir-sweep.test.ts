/**
 * R6 durability line, F-D2 (P2, repair of F-D): the temp sweep a locked memory write runs took files of other writers in a shared store directory.
 * A core store's in-flight `runs.json.<pid>.tmp` (this process's pid, held by no memory writer) was removed between its write and its rename, an
 * unrelated `notes.txt.<16 hex>` was removed, and a fresh random temp another process is about to rename (a read-log rotation, an event-log write)
 * was removed at once, with no stale window. The sweep takes only temps named from the document, and a random temp (no pid names its writer) only
 * once it is older than the lock's stale window.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>; no network.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

async function sharedDir() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-fd2-")));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "memory.json"), CLEAR as never);
  await store.put({ ...base, content: "Ana waters the ferns" });
  return { dir, store };
}

const hex16 = (): string => randomBytes(8).toString("hex");
const anHourAgo = (): Date => new Date(Date.now() - 3_600_000);

describe("R6 F-D2: the locked sweep leaves the temps of other writers in a shared store directory", () => {
  it("a core store's in-flight `<file>.<this pid>.tmp` survives a memory put, and its rename lands", async () => {
    const at = await sharedDir();
    const runs = path.join(at.dir, "runs.json");
    await writeFile(runs, "[]\n");
    const temp = `${runs}.${process.pid}.tmp`;
    await writeFile(temp, "[\"ERASURE_CANARY_101\"]\n");
    await at.store.put({ ...base, content: "Bo mends the net" });
    expect(existsSync(temp), "the other writer's temp is still there after the memory put").toBe(true);
    await rename(temp, runs);
    expect(readFileSync(runs, "utf8")).toContain("ERASURE_CANARY_101");
  });

  it("an audit-log shaped `<file>.<this pid>.<seq>.tmp` beside the document survives a memory put", async () => {
    const at = await sharedDir();
    await writeFile(path.join(at.dir, "audit.json"), "[]\n");
    const temp = path.join(at.dir, `audit.json.${process.pid}.7.tmp`);
    await writeFile(temp, "[]\n");
    await at.store.put({ ...base, content: "Bo mends the net" });
    expect(existsSync(temp)).toBe(true);
  });

  it("an unrelated `<file>.<16 hex>` in the directory survives a memory put, fresh or old", async () => {
    const at = await sharedDir();
    await writeFile(path.join(at.dir, "notes.txt"), "notes\n");
    const fresh = path.join(at.dir, `notes.txt.${hex16()}`), old = path.join(at.dir, `notes.txt.${hex16()}`);
    await writeFile(fresh, "a user file\n");
    await writeFile(old, "a user file\n");
    await utimes(old, anHourAgo(), anHourAgo());
    await at.store.put({ ...base, content: "Bo mends the net" });
    expect({ fresh: existsSync(fresh), old: existsSync(old) }).toEqual({ fresh: true, old: true });
  });

  it("a fresh event-log temp `<log>.<16 hex>` of another process survives a memory put", async () => {
    const at = await sharedDir();
    await writeFile(path.join(at.dir, "events.jsonl"), "");
    const temp = path.join(at.dir, `events.jsonl.${hex16()}`);
    await writeFile(temp, "{}\n");
    await at.store.put({ ...base, content: "Bo mends the net" });
    expect(existsSync(temp)).toBe(true);
  });

  it("a fresh read-log temp `<doc>.reads.jsonl.<16 hex>` of another process survives a put; one older than the stale window is swept", async () => {
    const at = await sharedDir();
    const fresh = path.join(at.dir, `memory.json.reads.jsonl.${hex16()}`), stale = path.join(at.dir, `memory.json.reads.jsonl.${hex16()}`);
    await writeFile(fresh, "{}\n", { mode: 0o600 });
    await writeFile(stale, "{}\n", { mode: 0o600 });
    await utimes(stale, anHourAgo(), anHourAgo());
    await at.store.put({ ...base, content: "Bo mends the net" });
    expect({ fresh: existsSync(fresh), stale: existsSync(stale) }).toEqual({ fresh: true, stale: false });
  });
});
