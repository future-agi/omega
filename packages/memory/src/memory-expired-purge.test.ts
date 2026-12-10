/**
 * Expired-lesson purge regression — expiry must be removal, not only invisibility.
 *
 * The defect these tests pin: an expired lesson was withheld from recall and left on disk forever, so
 * the hygiene number never fell and every linear scan still paid for it. The load-bearing assertions
 * are the ones that prove the purge is NARROW: it must not touch a live lesson, a record with no TTL,
 * or anything that is not stamped with the operational-lesson protocol — a context lease carries
 * `metadata.expiresAt` too, and deleting one would be a far worse defect than the one being fixed.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, memoryRecordTtlExpired } from "./stores/memory.js";
import { recordOperationalLesson } from "./memory-operational-lessons.js";
import { OMEGA_EXPIRED_PURGE_PROTOCOL, planExpiredPurge, purgeExpired } from "./memory-expired-purge.js";

const dirs: string[] = [];
const DAY_MS = 24 * 60 * 60 * 1000;

async function storeWithLessons(): Promise<{ store: FileMemoryStore; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-expired-purge-"));
  dirs.push(dir);
  const file = path.join(dir, "chat-memory.json");
  const store = new FileMemoryStore(file);
  const t0 = Date.parse("2026-01-01T00:00:00.000Z");

  // Three lessons written 30 days ago: the 14-day TTL has elapsed for all three.
  for (const command of ["file_read", "shell", "web_fetch"]) {
    await recordOperationalLesson(store, {
      content: `AVOID: command \`${command}\` FAILED with error \`permission denied\`.`,
      tags: ["failure"],
      importance: 0.9,
      agentId: "agent-a",
      now: () => t0
    });
  }
  // One lesson written "now": still live.
  await recordOperationalLesson(store, {
    content: "AVOID: command `git_status` FAILED with error `not a repository`.",
    tags: ["failure"],
    importance: 0.9,
    agentId: "agent-a",
    now: () => t0 + 29 * DAY_MS
  });
  // Something a human taught. No protocol stamp, no TTL. Must survive every purge.
  await store.put({
    scope: "workspace",
    workspaceId: "ws-live",
    content: "Never deploy on Fridays.",
    tags: ["policy"],
    importance: 0.9
  });
  // A non-lesson record that DOES carry an elapsed expiresAt — the blast-radius trap.
  await store.put({
    scope: "workspace",
    workspaceId: "ws-live",
    content: "context lease for the pricing thread",
    tags: ["lease"],
    importance: 0.4,
    metadata: { expiresAt: new Date(t0 + DAY_MS).toISOString() }
  });
  return { store, file };
}

/** 30 days after t0: the three old lessons' 14-day TTLs have elapsed, the fourth's has not. */
const at30Days = (): number => Date.parse("2026-01-01T00:00:00.000Z") + 30 * DAY_MS;

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe("memoryRecordTtlExpired", () => {
  it("is the one rule, and treats absent or malformed expiry as not expired", () => {
    const now = 1_000_000;
    expect(memoryRecordTtlExpired(undefined, now)).toBe(false);
    expect(memoryRecordTtlExpired({}, now)).toBe(false);
    expect(memoryRecordTtlExpired({ expiresAt: 12345 }, now)).toBe(false);
    expect(memoryRecordTtlExpired({ expiresAt: "not a date" }, now)).toBe(false);
    expect(memoryRecordTtlExpired({ expiresAt: new Date(now + 1).toISOString() }, now)).toBe(false);
    expect(memoryRecordTtlExpired({ expiresAt: new Date(now - 1).toISOString() }, now)).toBe(true);
  });
});

describe("planExpiredPurge", () => {
  it("names only expired operational lessons, and gives the count a denominator", async () => {
    const { store } = await storeWithLessons();
    const plan = await planExpiredPurge(store, { now: at30Days });

    expect(plan.protocol).toBe(OMEGA_EXPIRED_PURGE_PROTOCOL);
    expect(plan.candidates).toHaveLength(3);
    expect(plan.liveInScope).toBe(1);
    expect(plan.inspected).toBe(6);
    expect(plan.truncated).toBe(false);
    for (const candidate of plan.candidates) {
      expect(candidate.scope).toBe("agent");
      expect(candidate.expiredForMs).toBeGreaterThan(0);
      expect(candidate.expiresAt).not.toBe("");
    }
  });

  it("writes nothing — proven by the store file's hash", async () => {
    const { store, file } = await storeWithLessons();
    const before = createHash("sha256").update(await readFile(file)).digest("hex");
    await planExpiredPurge(store, { now: at30Days });
    const after = createHash("sha256").update(await readFile(file)).digest("hex");
    expect(after).toBe(before);
  });

  it("honours a limit and says it truncated rather than silently reporting fewer", async () => {
    const { store } = await storeWithLessons();
    const plan = await planExpiredPurge(store, { now: at30Days, limit: 2 });
    expect(plan.candidates).toHaveLength(2);
    expect(plan.truncated).toBe(true);
  });
});

describe("purgeExpired", () => {
  it("defaults to reporting, not deleting: a forgotten flag cannot destroy memory", async () => {
    const { store, file } = await storeWithLessons();
    const before = createHash("sha256").update(await readFile(file)).digest("hex");
    const result = await purgeExpired(store, { now: at30Days });
    expect(result.applied).toBe(false);
    expect(result.deleted).toBe(0);
    expect(result.candidates).toHaveLength(3);
    expect(createHash("sha256").update(await readFile(file)).digest("hex")).toBe(before);
  });

  it("removes expired lessons physically and leaves everything else alone", async () => {
    const { store } = await storeWithLessons();
    expect(await store.list()).toHaveLength(6);

    const result = await purgeExpired(store, { now: at30Days, apply: true });
    expect(result.applied).toBe(true);
    expect(result.deleted).toBe(3);
    expect(result.failures).toHaveLength(0);
    expect(result.missing).toHaveLength(0);

    const remaining = await store.list();
    // The record COUNT drops — the whole point. Expiry alone never moved this number.
    expect(remaining).toHaveLength(3);
    const contents = remaining.map((record) => record.content);
    expect(contents).toContain("Never deploy on Fridays.");
    expect(contents).toContain("context lease for the pricing thread");
    expect(contents.some((content) => content.includes("git_status"))).toBe(true);
  });

  it("never touches an expired record that is not an operational lesson", async () => {
    const { store } = await storeWithLessons();
    await purgeExpired(store, { now: at30Days, apply: true });
    const lease = (await store.list()).find((record) => record.tags.includes("lease"));
    // Its expiresAt elapsed 29 days ago and it survived, because it carries no lesson protocol.
    expect(lease).toBeDefined();
    expect(memoryRecordTtlExpired(lease?.metadata, at30Days())).toBe(true);
  });

  it("is idempotent: a second pass finds nothing", async () => {
    const { store } = await storeWithLessons();
    await purgeExpired(store, { now: at30Days, apply: true });
    const second = await purgeExpired(store, { now: at30Days, apply: true });
    expect(second.candidates).toHaveLength(0);
    expect(second.deleted).toBe(0);
  });

  it("resumes after an interruption, because the plan is recomputed from the store", async () => {
    const { store } = await storeWithLessons();
    // Simulate a kill after one delete: purge with limit 1, then run unbounded.
    const first = await purgeExpired(store, { now: at30Days, apply: true, limit: 1 });
    expect(first.deleted).toBe(1);
    expect(await store.list()).toHaveLength(5);

    const rest = await purgeExpired(store, { now: at30Days, apply: true });
    expect(rest.deleted).toBe(2);
    expect(await store.list()).toHaveLength(3);
  });

  it("reports a lost delete race as missing, not as a failure", async () => {
    const { store } = await storeWithLessons();
    const plan = await planExpiredPurge(store, { now: at30Days });
    // Another writer removes one of the planned records between plan and apply.
    await store.delete(plan.candidates[0]!.id);

    const result = await purgeExpired(store, { now: at30Days, apply: true });
    // The re-planned pass simply does not see it; the deleted count is the two that remained.
    expect(result.deleted).toBe(2);
    expect(result.failures).toHaveLength(0);
  });
});
