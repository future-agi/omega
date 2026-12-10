import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  FileOmegaAuditLogStore,
  makeEntry,
  readAuditChainAnchor,
  type OmegaAuditLogEntry
} from "./audit-log-store.js";
import { authorizeOmegaOperation } from "./operation-authorization.js";

const KEY = Buffer.alloc(32, 7); // Deterministic fixture, not a deployment key.
const AT = { recordedAt: "2026-10-31T00:00:00.000Z" };
const MODES = [{ name: "unkeyed", key: undefined }, { name: "keyed", key: KEY }];

function allow(id: string) {
  return authorizeOmegaOperation(
    { id, roles: ["admin"] },
    { action: "promote", resource: "release" },
    { roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }], defaultDecision: "deny" },
    { at: AT.recordedAt }
  );
}

async function ledgerPath(): Promise<string> {
  return path.join(await mkdtemp(path.join(tmpdir(), "omega-audit-writers-")), "audit.json");
}

async function durableEntries(file: string): Promise<OmegaAuditLogEntry[]> {
  return (JSON.parse(await readFile(file, "utf8")) as { entries: OmegaAuditLogEntry[] }).entries;
}

async function assertAcknowledged(file: string, entries: OmegaAuditLogEntry[], key?: Buffer) {
  const onDisk = await durableEntries(file);
  expect(onDisk).toHaveLength(entries.length);
  expect(new Set(onDisk.map((entry) => entry.entryId)).size).toBe(entries.length);
  for (const entry of entries) expect(onDisk).toContainEqual(entry);
  for (const [index, entry] of onDisk.entries()) {
    expect(entry.entryId).toMatch(new RegExp(`^audit-${String(index).padStart(12, "0")}-`));
    expect(entry.previousHash).toBe(index === 0 ? null : onDisk[index - 1]!.hash);
  }
  const reader = new FileOmegaAuditLogStore(file, key);
  expect(await reader.list()).toHaveLength(entries.length);
  expect(await reader.verifyChain()).toEqual({ ok: true, length: entries.length });
  const anchor = await readAuditChainAnchor(file, key);
  if (key === undefined) {
    expect(anchor.kind).toBe("absent");
  } else {
    expect(anchor.kind).toBe("verified");
    if (anchor.kind === "verified") {
      expect(anchor.anchor.length).toBe(entries.length);
      expect(anchor.anchor.headHash).toBe(onDisk.at(-1)!.hash);
      expect(anchor.anchor.headEntryId).toBe(onDisk.at(-1)!.entryId);
    }
  }
}

describe("FileOmegaAuditLogStore independent writers", () => {
  it.each(MODES)("retains alternating acknowledged records with $name writers", async ({ key }) => {
    const file = await ledgerPath();
    const first = new FileOmegaAuditLogStore(file, key);
    const second = new FileOmegaAuditLogStore(file, key);
    // Both caches are empty before either writer records. A per-instance queue cannot protect this.
    expect(await first.list()).toEqual([]);
    expect(await second.list()).toEqual([]);
    const a = await first.record(allow("a"), AT);
    const b = await second.record(allow("b"), AT);
    const c = await first.record(allow("c"), AT);
    await assertAcknowledged(file, [a, b, c], key);
    expect(b.previousHash).toBe(a.hash);
    expect(c.previousHash).toBe(b.hash);
    expect(await first.verifyChain()).toEqual({ ok: true, length: 3 });
    expect(await second.verifyChain()).toEqual({ ok: true, length: 3 });
  });

  it.each(MODES)("retains concurrent acknowledgments with $name writers", async ({ key }) => {
    const file = await ledgerPath();
    const first = new FileOmegaAuditLogStore(file, key);
    const second = new FileOmegaAuditLogStore(file, key);
    const seed = await first.record(allow("seed"), AT);
    await second.list();
    const entries = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      (index % 2 === 0 ? first : second).record(allow(`concurrent-${index}`), AT)
    ));
    await assertAcknowledged(file, [seed, ...entries], key);
  });

  it.each(MODES)("preserves single-instance payloads and recovers after rejection in $name mode", async ({ key }) => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, key);
    const entries = await Promise.all([store.record(allow("a"), AT), store.record(allow("b"), AT)]);
    await expect(store.record(allow("invalid"), { recordedAt: "invalid" })).rejects.toThrow(TypeError);
    entries.push(await store.record(allow("c"), AT));
    const expected: OmegaAuditLogEntry[] = [];
    for (const [index, id] of ["a", "b", "c"].entries()) {
      expected.push(makeEntry(allow(id), index, AT, expected.at(-1)?.hash ?? null, key, key !== undefined));
    }
    expect(entries).toEqual(expected);
    expect(await readFile(file, "utf8")).toBe(`${JSON.stringify({ version: 1, entries: expected }, null, 2)}\n`);
    await assertAcknowledged(file, entries, key);
    expect(await store.get(entries[0]!.entryId)).toEqual(entries[0]);
    await expect(readFile(`${file}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reloads under the lock and releases it when reloading rejects", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const first = await store.record(allow("first"), AT);
    const original = await readFile(file, "utf8");
    await writeFile(file, "{not-json", "utf8");
    await expect(store.record(allow("not-recorded"), AT)).rejects.toThrow(SyntaxError);
    expect(await readFile(file, "utf8")).toBe("{not-json");
    await expect(readFile(`${file}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(file, original, "utf8");
    const next = await store.record(allow("next"), AT);
    await assertAcknowledged(file, [first, next], KEY);
  });

  it("waits for a lock held by another process instead of overwriting the ledger", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const first = await store.record(allow("first"), AT);
    const original = await readFile(file, "utf8");
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { open, unlink } from 'node:fs/promises';
      const lockPath = process.argv[1];
      const lock = await open(lockPath, 'wx', 0o600);
      await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      process.stdout.write('ready');
      for await (const chunk of process.stdin) { break; }
      await lock.close();
      await unlink(lockPath);
    `, `${file}.lock`], { stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close");
    let pending: Promise<OmegaAuditLogEntry> | undefined;
    try {
      await Promise.race([
        once(child.stdout!, "data"),
        closed.then(() => { throw new Error("Lock holder exited before signaling readiness"); })
      ]);
      let settled = false;
      pending = store.record(allow("second"), AT);
      void pending.then(() => { settled = true; }, () => { settled = true; });
      await delay(100);
      expect(settled).toBe(false);
      expect(await readFile(file, "utf8")).toBe(original);
      child.stdin!.end("release");
      expect((await closed)[0]).toBe(0);
      const second = await pending;
      await assertAcknowledged(file, [first, second], KEY);
    } finally {
      child.stdin!.end();
      await closed;
      await pending?.catch(() => undefined);
    }
  });

  it("times out without stealing an old lock or altering acknowledged data", async () => {
    const file = await ledgerPath();
    const store = new FileOmegaAuditLogStore(file, KEY);
    await store.record(allow("first"), AT);
    const original = await readFile(file, "utf8");
    // Age is not proof that the holder is dead: this PID is still live.
    const holder = JSON.stringify({ pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z" });
    await writeFile(`${file}.lock`, holder, { flag: "wx" });
    await expect(store.record(allow("blocked"), AT)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(await readFile(`${file}.lock`, "utf8")).toBe(holder);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await store.verifyChain()).toEqual({ ok: true, length: 1 });
  }, 20_000);
});
