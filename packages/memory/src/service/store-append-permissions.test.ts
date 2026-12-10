import {
  chmodSync, closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync,
  writeFileSync, writeSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createManagedMemoryStore, type GrantOpRecord, type ManagedMemoryStore, type NodeOpRecord
} from "./store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./types.js";

const AT = "2026-07-01T00:00:00.000Z";
const NODE: NodeOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "node_added", path: "org:permission-prior",
  kind: "org", version: 1, at: AT, by: "permission-admin"
};
const NEXT_NODE: NodeOpRecord = { ...NODE, path: "org:permission-next", version: 2 };
const GRANT: GrantOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "grant", node: "org:permission-prior",
  principalId: "permission-reader", rights: ["read", "write"], by: "permission-admin", at: AT
};
const REVOKE: GrantOpRecord = { ...GRANT, op: "revoke", rights: ["write"] };
const journals = ["node", "grant"] as const;
const tails = ["empty", "terminated", "unterminated-valid", "torn-json", "terminated-malformed"] as const;
type Tail = typeof tails[number];
const roots: string[] = [];

function fixture(kind: typeof journals[number]) {
  const rootDir = mkdtempSync(join(tmpdir(), "omega-store-permission-"));
  roots.push(rootDir);
  mkdirSync(join(rootDir, "memory-service"));
  const file = join(rootDir, "memory-service", kind === "node" ? "tree.jsonl" : "grants.jsonl");
  const prior = kind === "node" ? NODE : GRANT;
  const next = kind === "node" ? NEXT_NODE : REVOKE;
  const store = createManagedMemoryStore({ rootDir }); // Standalone public store; never rehydrates.
  const append = () => kind === "node" ? store.appendNodeOp(NEXT_NODE) : store.appendGrantOp(REVOKE);
  const load = (reader: ManagedMemoryStore): readonly unknown[] =>
    kind === "node" ? reader.loadNodeOps() : reader.loadGrantOps();
  return { rootDir, file, prior, next, append, load };
}

function line(record: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

function caught(operation: () => unknown): unknown {
  try { operation(); } catch (error) { return error; }
  return undefined;
}

function expectAccessError(error: unknown): void {
  expect(error instanceof Error, "a real filesystem permission error is required").toBe(true);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  expect(code === "EACCES" || code === "EPERM", "access is denied, not a missing path or bad descriptor").toBe(true);
}

function expectUnreadable(file: string): void {
  expectAccessError(caught(() => readFileSync(file)));
  expect(statSync(file).mode & 0o777, "production append must not chmod the log").toBe(0o200);
}

function seed(prior: unknown, tail: Tail): Buffer {
  if (tail === "empty") return Buffer.alloc(0);
  if (tail === "unterminated-valid") return Buffer.from(JSON.stringify(prior));
  const healthy = line(prior);
  if (tail === "terminated") return healthy;
  const torn = Buffer.concat([Buffer.from('{"unfinished":"'), Buffer.from([0xe2, 0x82])]);
  return Buffer.concat([healthy, torn, ...(tail === "terminated-malformed" ? [Buffer.from("\n")] : [])]);
}

beforeEach(() => {
  // No skip and no root-as-proof: the parent must select an isolated, genuinely unprivileged POSIX venue.
  expect(process.platform !== "win32", "POSIX permission venue is required").toBe(true);
  const uid = process.getuid?.();
  const euid = process.geteuid?.();
  expect(typeof uid === "number" && uid > 0, "real UID must be nonzero").toBe(true);
  expect(typeof euid === "number" && euid > 0, "effective UID must be nonzero").toBe(true);
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.each(journals)("standalone store POSIX permissions %s", (kind) => {
  it("PERM-COMPAT acknowledges append to a healthy write-only log", () => {
    const f = fixture(kind);
    const original = line(f.prior);
    writeFileSync(f.file, original, { mode: 0o600 });
    chmodSync(f.file, 0o200); // Only this test's synthetic file; never a real journal.
    try {
      expectUnreadable(f.file);
      // Prove actual append access on THIS file under the same UID, independently of the store.
      const fd = openSync(f.file, "a");
      try {
        expect(writeSync(fd, Buffer.from("\n")), "raw append permission control writes one byte").toBe(1);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      expectUnreadable(f.file);
      f.append(); // BASE succeeds, a+ intermediate fails here, successor must succeed.
      expectUnreadable(f.file);
    } finally {
      chmodSync(f.file, 0o600); // Reader verification only AFTER the store returned/threw.
    }
    const before = Buffer.concat([original, Buffer.from("\n")]);
    const bytes = readFileSync(f.file);
    // Compatibility compares public append/reload semantics, not a hook or one version's fence policy.
    const unfenced = Buffer.concat([before, line(f.next)]);
    const fenced = Buffer.concat([before, Buffer.from("\n"), line(f.next)]);
    expect(bytes.equals(unfenced) || bytes.equals(fenced), "only an optional blank boundary and the new record may be added").toBe(true);
    expect(f.load(createManagedMemoryStore({ rootDir: f.rootDir }))).toEqual([f.prior, f.next]);
  });

  it.each(tails)("PERM-FENCE separates an unreadable %s log on every append", (tail) => {
    const f = fixture(kind);
    const before = seed(f.prior, tail);
    writeFileSync(f.file, before, { mode: 0o600 });
    chmodSync(f.file, 0o200);
    try {
      expectUnreadable(f.file);
      f.append();
      expectUnreadable(f.file);
      f.append(); // Even a previously acknowledged append does not make a cached tail authoritative.
      expectUnreadable(f.file);
    } finally {
      chmodSync(f.file, 0o600);
    }
    const firstFence = before.length > 0 ? "\n" : "";
    const expected = Buffer.concat([before, Buffer.from(firstFence), line(f.next), Buffer.from("\n"), line(f.next)]);
    expect(readFileSync(f.file).equals(expected), "unreadable nonempty logs receive conservative LF fences; old bytes stay exact").toBe(true);
    expect(f.load(createManagedMemoryStore({ rootDir: f.rootDir }))).toEqual([
      ...(tail === "empty" ? [] : [f.prior]), f.next, f.next
    ]);
  });

  it("PERM-READABLE keeps healthy readable log bytes unchanged except for the record", () => {
    const f = fixture(kind);
    const before = line(f.prior);
    writeFileSync(f.file, before, { mode: 0o600 });
    chmodSync(f.file, 0o600);
    expect(readFileSync(f.file).equals(before), "readable positive really reads seeded content").toBe(true);
    f.append();
    expect(readFileSync(f.file).equals(Buffer.concat([before, line(f.next)])), "readable LF-terminated log has no extra blank line").toBe(true);
    expect(statSync(f.file).mode & 0o777).toBe(0o600);
    expect(f.load(createManagedMemoryStore({ rootDir: f.rootDir }))).toEqual([f.prior, f.next]);
  });

  it("PERM-DENIED propagates denied write access without changing bytes or mode", () => {
    const f = fixture(kind);
    const before = line(f.prior);
    writeFileSync(f.file, before, { mode: 0o600 });
    chmodSync(f.file, 0o400);
    expect(readFileSync(f.file).equals(before), "read still works in the denied-write control").toBe(true);
    expectAccessError(caught(() => {
      const fd = openSync(f.file, "a");
      closeSync(fd);
    }));
    expectAccessError(caught(f.append));
    expect(readFileSync(f.file).equals(before), "a rejected append preserves the entire log").toBe(true);
    expect(statSync(f.file).mode & 0o777).toBe(0o400);
    expect(f.load(createManagedMemoryStore({ rootDir: f.rootDir }))).toEqual([f.prior]);
  });
});
