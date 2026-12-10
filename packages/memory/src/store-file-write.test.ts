/**
 * The shared store-file writer (durability r4, I4): a replace refuses a symlinked target or parent and leaves what a link points at alone, an exclusive
 * no-follow temp open never reaches through a planted name, a file lands with mode 0600 and no temp stays, and an append refuses a link too.
 * Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { StoreFileRefusedError, appendStoreFile, appendStoreFileSync, removeEntryNoFollowSync, writeStoreFile, writeStoreFileSync } from "./store-file-write.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function layout() {
  const top = mkdtempSync(path.join(tmpdir(), "omega-store-file-write-"));
  dirs.push(top);
  const dir = path.join(top, "store"), outside = path.join(top, "outside");
  mkdirSync(dir); mkdirSync(outside);
  const victim = path.join(outside, "victim.txt");
  writeFileSync(victim, "VICTIM ERASURE_CANARY_81\n");
  return { top, dir, outside, victim };
}

describe("store file writer", () => {
  it("replaces a file with mode 0600, leaves no temp, and the old bytes are gone", async () => {
    const at = layout();
    const target = path.join(at.dir, "doc.json");
    writeFileSync(target, "old", { mode: 0o644 });
    writeStoreFileSync(target, "new");
    await writeStoreFile(target, "newer");
    expect(readFileSync(target, "utf8")).toBe("newer");
    expect((lstatSync(target).mode & 0o777).toString(8)).toBe("600");
    expect(readdirSync(at.dir)).toEqual(["doc.json"]);
  });

  it("refuses a symlink at the target name and leaves the file it points at byte-identical", async () => {
    const at = layout();
    const target = path.join(at.dir, "doc.json");
    symlinkSync(at.victim, target);
    expect(() => writeStoreFileSync(target, "x")).toThrow(StoreFileRefusedError);
    await expect(writeStoreFile(target, "x")).rejects.toThrow(StoreFileRefusedError);
    expect(readFileSync(at.victim, "utf8")).toBe("VICTIM ERASURE_CANARY_81\n");
    expect(readdirSync(at.dir)).toEqual(["doc.json"]);
  });

  it("refuses a parent directory that is a symlink and writes nothing into the real directory", async () => {
    const at = layout();
    const link = path.join(at.top, "link");
    symlinkSync(at.dir, link);
    expect(() => writeStoreFileSync(path.join(link, "doc.json"), "x")).toThrow(StoreFileRefusedError);
    await expect(writeStoreFile(path.join(link, "doc.json"), "x")).rejects.toThrow(StoreFileRefusedError);
    expect(() => appendStoreFileSync(path.join(link, "log.jsonl"), "x\n")).toThrow(StoreFileRefusedError);
    await expect(appendStoreFile(path.join(link, "log.jsonl"), "x\n")).rejects.toThrow(StoreFileRefusedError);
    expect(readdirSync(at.dir)).toEqual([]);
  });

  it("opens the temp exclusively: a planted name is an error and the planted link's target is untouched", () => {
    const at = layout();
    const target = path.join(at.dir, "doc.json");
    symlinkSync(at.victim, `${target}.0123456789abcdef`);
    expect(() => writeStoreFileSync(target, "x", { tempSuffix: () => "0123456789abcdef" })).toThrow();
    expect(readFileSync(at.victim, "utf8")).toBe("VICTIM ERASURE_CANARY_81\n");
  });

  it("a before-commit failure removes the temp and keeps the target", () => {
    const at = layout();
    const target = path.join(at.dir, "doc.json");
    writeFileSync(target, "old");
    expect(() => writeStoreFileSync(target, "new", { beforeCommit: () => { throw new Error("stop"); } })).toThrow("stop");
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(at.dir)).toEqual(["doc.json"]);
  });

  it("append creates 0600, adds bytes, and refuses a symlink at the name", async () => {
    const at = layout();
    const log = path.join(at.dir, "log.jsonl");
    appendStoreFileSync(log, "a\n");
    await appendStoreFile(log, "b\n");
    expect(readFileSync(log, "utf8")).toBe("a\nb\n");
    expect((lstatSync(log).mode & 0o777).toString(8)).toBe("600");
    const linked = path.join(at.dir, "linked.jsonl");
    symlinkSync(at.victim, linked);
    expect(() => appendStoreFileSync(linked, "x\n")).toThrow(StoreFileRefusedError);
    expect(readFileSync(at.victim, "utf8")).toBe("VICTIM ERASURE_CANARY_81\n");
  });

  it("removeEntryNoFollow removes a directory without entering a link inside it", () => {
    const at = layout();
    const entry = path.join(at.dir, "entry");
    mkdirSync(entry);
    symlinkSync(at.outside, path.join(entry, "to-outside"));
    writeFileSync(path.join(entry, "file"), "x");
    removeEntryNoFollowSync(entry);
    expect(readdirSync(at.dir)).toEqual([]);
    expect(readFileSync(at.victim, "utf8")).toBe("VICTIM ERASURE_CANARY_81\n");
  });
});
