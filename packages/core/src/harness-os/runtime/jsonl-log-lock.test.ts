import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { jsonlLogLockPath, withJsonlLogLock } from "./jsonl-log-lock.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function linkedLog(): { readonly first: string; readonly alias: string; readonly root: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-jsonl-lock-"));
  roots.push(root);
  const first = path.join(root, "a", "log.jsonl");
  const alias = path.join(root, "b", "alias.jsonl");
  mkdirSync(path.dirname(first), { recursive: true });
  mkdirSync(path.dirname(alias), { recursive: true });
  writeFileSync(first, "");
  linkSync(first, alias);
  return { first, alias, root };
}

const timeout = (lockPath: string) => new Error(`timed out on ${lockPath}`);

describe("one lock for every name of one log", () => {
  it("jsonl writers: hard-link names of one log share one lock path", () => {
    const { first, alias, root } = linkedLog();
    const other = path.join(root, "other.jsonl");
    writeFileSync(other, "");
    expect(jsonlLogLockPath(alias)).toBe(jsonlLogLockPath(first));
    expect(jsonlLogLockPath(other)).not.toBe(jsonlLogLockPath(first));
  });

  it("jsonl writers: a log that does not exist yet is not created by its lock", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-jsonl-lock-"));
    roots.push(root);
    const missing = path.join(root, "missing.jsonl");
    expect(jsonlLogLockPath(missing)).toBeUndefined();
    expect(withJsonlLogLock(missing, timeout, () => existsSync(missing))).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  it("jsonl writers: a nested lock of one log, through either name, runs at once in the same thread", () => {
    const { first, alias } = linkedLog();
    const started = Date.now();
    expect(withJsonlLogLock(first, timeout, () => withJsonlLogLock(alias, timeout, () => withJsonlLogLock(first, timeout, () => 42)))).toBe(42);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it.skipIf(process.platform === "win32")("jsonl writers: the identity lock lives in a directory only this user can open", () => {
    const { first } = linkedLog();
    const lockPath = jsonlLogLockPath(first);
    expect(lockPath).toBeDefined();
    withJsonlLogLock(first, timeout, () => {
      const info = statSync(path.dirname(lockPath as string));
      expect(info.uid).toBe(process.getuid?.());
      expect(info.mode & 0o077).toBe(0);
      expect(existsSync(lockPath as string)).toBe(true);
    });
    expect(existsSync(lockPath as string)).toBe(false);
  });
  it.skipIf(process.platform === "win32")("jsonl writers: an unusable temp directory leaves a log with one name on its path lock, and refuses a hard-linked one", () => {
    const { first, root } = linkedLog();
    const single = path.join(root, "single.jsonl");
    writeFileSync(single, "");
    const notADirectory = path.join(root, "not-a-directory");
    writeFileSync(notADirectory, "");
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = notADirectory;
    try {
      expect(withJsonlLogLock(single, timeout, () => 7)).toBe(7);
      expect(() => withJsonlLogLock(first, timeout, () => 7)).toThrow();
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    expect(existsSync(`${single}.lock`)).toBe(false);
  });
});
