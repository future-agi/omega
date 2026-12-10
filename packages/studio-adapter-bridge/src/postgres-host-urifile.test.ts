// The per-deployment URI file hand-off is descriptor-based: no ownership or mode change by PATH anywhere in the
// host, the file and its directory are opened without following symlinks and checked by fstat, and a symlink, a hardlink, a
// foreign owner or a loose directory mode is refused with the one fixed message before any ownership moves.
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handUriToChild } from "./postgres-host.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = (): string => { const root = mkdtempSync(path.join(tmpdir(), "bridge-pg-urifile-")); roots.push(root); chmodSync(root, 0o700); return root; };
const REFUSED = "bridge postgres configuration refused";
const HOST = { uid: process.getuid!(), gid: process.getgid!() };
const OWNER = { uid: HOST.uid + 1, gid: HOST.gid + 1 };
const sentinelOf = (root: string): { file: string; before: () => string } => {
  const file = path.join(root, "sentinel");
  writeFileSync(file, "SENTINEL-BYTES", { mode: 0o640 });
  chmodSync(file, 0o640);
  return { file, before: () => { const info = statSync(file); return `${info.mode}:${info.uid}:${info.nlink}:${readFileSync(file, "utf8")}`; } };
};
const attempt = (run: () => unknown): string => { try { run(); return "no refusal"; } catch (error) { return (error as Error).message; } };

describe("URIFILE: descriptor-based hand-off", () => {
  it("URIFILE-SYMLINK-SWAP-DOES-NOT-CHOWN-TARGET: the final name swapped for a symlink to a sentinel is refused, nothing is chowned, the sentinel is unchanged", () => {
    const root = scratch(), directory = path.join(root, "d"), file = path.join(directory, "uri");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(file, "uri", { mode: 0o600 });
    const sentinel = sentinelOf(root), before = sentinel.before();
    rmSync(file);
    symlinkSync(sentinel.file, file);
    const calls: unknown[] = [];
    expect(attempt(() => handUriToChild(directory, file, OWNER, HOST, (...args) => { calls.push(args); }))).toBe(REFUSED);
    expect(calls).toEqual([]);
    expect(sentinel.before()).toBe(before);
  });

  it("URIFILE-HARDLINK-NOT-WRITTEN-THROUGH: a final name that is a hardlink to a sentinel is refused and the sentinel is unchanged", () => {
    const root = scratch(), directory = path.join(root, "d"), file = path.join(directory, "uri");
    mkdirSync(directory, { mode: 0o700 });
    const sentinel = sentinelOf(root);
    linkSync(sentinel.file, file);
    const before = sentinel.before();
    const calls: unknown[] = [];
    expect(attempt(() => handUriToChild(directory, file, OWNER, HOST, (...args) => { calls.push(args); }))).toBe(REFUSED);
    expect(calls).toEqual([]);
    expect(sentinel.before()).toBe(before);
  });

  it("URIDIR-EXISTING-BAD-MODE-OR-OWNER-REFUSED: a directory with group or other bits, or one the host does not own, is refused before any ownership moves", () => {
    const root = scratch(), directory = path.join(root, "d"), file = path.join(directory, "uri");
    mkdirSync(directory, { mode: 0o750 });
    chmodSync(directory, 0o750);
    writeFileSync(file, "uri", { mode: 0o600 });
    const calls: unknown[] = [];
    const record = (...args: unknown[]): void => { calls.push(args); };
    expect(attempt(() => handUriToChild(directory, file, OWNER, HOST, record))).toBe(REFUSED);
    chmodSync(directory, 0o700);
    expect(attempt(() => handUriToChild(directory, file, OWNER, { uid: HOST.uid + 7, gid: HOST.gid }, record))).toBe(REFUSED);
    expect(calls).toEqual([]);
  });

  it("URIDIR-SYMLINK-REFUSED: a directory that is a symlink is refused", () => {
    const root = scratch(), real = path.join(root, "real"), link = path.join(root, "link");
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(path.join(real, "uri"), "uri", { mode: 0o600 });
    symlinkSync(real, link);
    const calls: unknown[] = [];
    expect(attempt(() => handUriToChild(link, path.join(link, "uri"), OWNER, HOST, (...args) => { calls.push(args); }))).toBe(REFUSED);
    expect(calls).toEqual([]);
  });

  it("URIFILE-NO-PATH-CHOWN-IN-HOST-SOURCE: postgres-host.ts never changes ownership or mode by path", () => {
    const source = readFileSync(new URL("./postgres-host.ts", import.meta.url), "utf8").split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*")).join("\n");
    expect(source).not.toMatch(/\b(chownSync|lchownSync|chmodSync)\b/);
  });
});
