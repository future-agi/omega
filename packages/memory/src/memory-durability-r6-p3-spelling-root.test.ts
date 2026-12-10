/**
 * R6, R5-P3-b: the read-log spelling scan of an erase (`readLogSpellingsOf`) resolves the document name with `resolveStorePathSync`, which
 * follows a link. When the document name inside the store root is a link to a file in another directory, the scan named the read log
 * beside that file (`<target>.reads.jsonl`) and the scrub rewrote it: a write outside the store root. The scan refuses such a target
 * with a value-free error, and the file outside the root keeps its bytes.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>.
 */
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryReadLogEraseError, MemoryReadLogSidecar } from "./stores/memory-read-log.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA_ID = "mem_ana_ERASURE_CANARY_61";
const entryFor = (id: string): string => `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", op: "get", ids: [id], scopes: [] })}\n`;

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "omega-r6-p3-spelling-"));
  dirs.push(base);
  const root = path.join(base, "root"), outside = path.join(base, "outside");
  await Promise.all([root, outside].map((dir) => mkdir(dir, { recursive: true })));
  const victimDocument = path.join(outside, "memory.json"), victimLog = `${victimDocument}.reads.jsonl`;
  await writeFile(victimDocument, "{}", { mode: 0o600 });
  const original = entryFor(ANA_ID) + entryFor("mem_other");
  await writeFile(victimLog, original, { mode: 0o600 });
  const document = path.join(root, "memory.json");
  await symlink(victimDocument, document);
  return { root, outside, document, victimLog, original, own: `${document}.reads.jsonl` };
}

describe("R6 R5-P3-b: the read-log spelling scan does not rewrite a file outside the store root", () => {
  it("an erase whose document name is a link to another directory leaves the read log there byte-identical", async () => {
    const at = await fixture();
    const log = new MemoryReadLogSidecar(at.own, 1000, at.document);
    await log.erase(new Set([ANA_ID])).catch(() => undefined);
    expect(await readFile(at.victimLog, "utf8"), "the read log outside the store root is byte-identical").toBe(at.original);
    expect((await readdir(at.outside)).sort(), "nothing new exists outside the store root").toEqual(["memory.json", "memory.json.reads.jsonl"]);
    expect(lstatSync(at.document).isSymbolicLink(), "the link is still a link").toBe(true);
  });

  it("the erase is refused with a value-free error (no path in the message)", async () => {
    const at = await fixture();
    const log = new MemoryReadLogSidecar(at.own, 1000, at.document);
    const failure = await log.erase(new Set([ANA_ID])).then(() => undefined, (error: unknown) => error);
    expect(failure, "the erase is refused").toBeInstanceOf(MemoryReadLogEraseError);
    const message = String((failure as Error | undefined)?.message);
    expect(message).not.toContain(at.root);
    expect(message).not.toContain(at.outside);
  });

  it("CONTROL a document inside the root still has its own read log scrubbed", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "omega-r6-p3-spelling-ctl-"));
    dirs.push(base);
    const document = path.join(base, "memory.json");
    await writeFile(document, "{}", { mode: 0o600 });
    await writeFile(`${document}.reads.jsonl`, entryFor(ANA_ID) + entryFor("mem_other"), { mode: 0o600 });
    const log = new MemoryReadLogSidecar(`${document}.reads.jsonl`, 1000, document);
    await log.erase(new Set([ANA_ID]));
    const after = await readFile(`${document}.reads.jsonl`, "utf8");
    expect(after).not.toContain(ANA_ID);
    expect(after).toContain("mem_other");
  });
});
