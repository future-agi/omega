/**
 * D4 RESIDUAL REGRESSION — the junk already on disk.
 *
 * Reproduced against the owner's live `.omega/chat-memory.json`, read-only, hours after the write-path fix:
 *
 *   live store: 22 records
 *   AVOID: 7 (31.8%), distinct: 7 | scopes {"workspace":7} | importance [0.9] | with expiresAt: 0
 *   max importance in store: 0.9, held by: ["AVOID: command `file_read` FAILED with e", …]
 *
 * The store below is that shape, rebuilt from the measured facts.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";
import {
  legacyOperationalLessonReasons,
  planOperationalLessonSweep,
  sweepLegacyOperationalLessons
} from "./memory-operational-lesson-sweep.js";
import { OMEGA_OPERATIONAL_LESSON_PROTOCOL } from "./memory-operational-lessons.js";

const dirs: string[] = [];

async function legacyStore(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-lesson-sweep-"));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "chat-memory.json"));
  // Seven distinct AVOID lessons, workspace-scoped, 0.9, no expiry — the live shape.
  for (const command of ["file_read", "file_list", "shell", "web_fetch", "git_status", "npm_test", "docker_ps"]) {
    await store.put({
      scope: "workspace",
      workspaceId: "ws-live",
      content: `AVOID: command \`${command}\` FAILED with error \`permission denied\` — try an alternative.`,
      tags: ["failure"],
      importance: 0.9,
      metadata: { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: command, toolCallId: `legacy-${command}` }
    });
  }
  // Taught policy a human wrote, at the same importance. It must survive untouched.
  await store.put({
    scope: "workspace",
    workspaceId: "ws-live",
    content: "TAUGHT POLICY: vendor invoices are net-45",
    tags: ["policy"],
    importance: 0.9
  });
  // A human-taught rule that HAPPENS to start with AVOID. Content prefix alone must not condemn it.
  //
  // CORRECTED 2026-07-28. This used to pass `metadata: { expiresAt: undefined as never }` to express "no
  // expiry", and the store REFUSED it — correctly. `JsonObject` has no `undefined`, which is why the line
  // needed an `as never` to compile at all, and a key that JSON silently drops is exactly the
  // accept-then-erase the write guard exists to stop: written, absent on reload, and gone for good at the
  // next flush. The fixture was asserting the store should accept a record it must not. "No expiry" is the
  // ABSENCE of the key, which is what a legacy lesson actually looks like on disk, so the key is absent
  // here. The four tests that this line failed did so before their first assertion ran.
  await store.put({
    scope: "workspace",
    workspaceId: "ws-live",
    content: "AVOID: never deploy on Fridays — the on-call rota is thin.",
    tags: ["policy"],
    importance: 0.9
  });
  return store;
}

afterAll(async () => {
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("D4 residual: the sweep migrates junk already stored, and only junk", () => {
  it("plans the migration and names why each record qualified, without writing", async () => {
    const store = await legacyStore();
    const plan = await planOperationalLessonSweep(store);
    expect(plan.inspected).toBe(9);
    expect(plan.alreadyMigrated).toBe(0);
    // Seven actual provenance-bearing legacy lessons; the human AVOID line remains ambiguous.
    expect(plan.candidates.length).toBe(7);
    expect(plan.ambiguous).toHaveLength(1);
    expect(plan.candidates[0]?.reasons).toContain("stored in the workspace scope, where taught policy lives");
    expect(plan.candidates[0]?.reasons).toContain("importance 0.9 is inside the taught-policy band");
    expect(plan.candidates[0]?.reasons).toContain("no expiry, so it is recalled forever");
    // Planning writes nothing.
    expect((await store.list("workspace")).length).toBe(9);
  });

  it("never touches a taught record that does not look like distiller output", async () => {
    const store = await legacyStore();
    const taught = (await store.list("workspace")).find((record) => record.content.startsWith("TAUGHT POLICY"))!;
    expect(legacyOperationalLessonReasons(taught)).toEqual([]);
    await sweepLegacyOperationalLessons(store, { fallbackAgentId: "agent-live" });
    const survivors = await store.list("workspace");
    expect(survivors.map((record) => record.content)).toContain("TAUGHT POLICY: vendor invoices are net-45");
    expect(survivors.find((record) => record.content.startsWith("TAUGHT POLICY"))?.importance).toBe(0.9);
  });

  it("moves the junk out of the workspace scope, demotes it and gives it an expiry", async () => {
    const store = await legacyStore();
    const result = await sweepLegacyOperationalLessons(store, { fallbackAgentId: "agent-live" });
    expect(result.failures).toEqual([]);
    expect(result.migrated).toBe(7);

    const workspace = await store.list("workspace");
    expect(workspace.filter((record) => record.content.startsWith("AVOID:"))).toHaveLength(1);
    // The highest-ranked content in the store is taught policy again, which was the whole point.
    expect(Math.max(...workspace.map((record) => record.importance))).toBe(0.9);
    expect(workspace).toHaveLength(2);

    const lessons = await store.list("agent");
    expect(lessons).toHaveLength(7);
    for (const lesson of lessons) {
      expect(lesson.agentId).toBe("agent-live");
      expect(lesson.importance).toBeLessThanOrEqual(0.5);
      expect(typeof lesson.metadata?.expiresAt).toBe("string");
      expect(lesson.metadata?.operationalLessonProtocol).toBe(OMEGA_OPERATIONAL_LESSON_PROTOCOL);
      expect(lesson.metadata?.migratedFromScope).toBe("workspace");
      expect(lesson.metadata?.migratedFromImportance).toBe(0.9);
    }
  });


  /**
   * ARTICLE XI — the interruption window, pinned deterministically.
   *
   * Discovered by SIGKILL sampling: the sweep used to delete before writing, and 5 of 16 kills on a
   * 400-lesson store destroyed exactly one lesson each. `sleep`-and-kill found the defect but cannot
   * guard against its return, so the regression is a store proxy that simulates death at the worst
   * instant — right after the write, before the delete — and then asserts the two properties that
   * matter: nothing was lost, and a normal re-run converges.
   */
  it("loses nothing when the process dies between the write and the delete", async () => {
    const store = await legacyStore();
    const before = (await store.list()).map((record) => record.content).sort();

    // A store that accepts every write but silently refuses every delete: exactly the state the disk
    // is in when the process is killed after `put` returns and before `delete` runs.
    const deathAfterWrite: MemoryStore = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "delete") {
          return async (): Promise<boolean> => false;
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as unknown as MemoryStore;

    await sweepLegacyOperationalLessons(deathAfterWrite, { fallbackAgentId: "agent-live" });

    // Every legacy lesson still exists — as a native copy, and (redundantly) as the un-deleted
    // original. A duplicate is recoverable. Under delete-first this assertion failed with a LOSS.
    const after = (await store.list()).map((record) => record.content);
    for (const content of before) {
      expect(after).toContain(content);
    }
    expect(after.length).toBeGreaterThan(before.length);
  });

  it("self-heals: a re-run after that interrupted sweep converges to one record per lesson", async () => {
    const store = await legacyStore();
    const distinctBefore = new Set((await store.list()).map((record) => record.content)).size;

    const deathAfterWrite: MemoryStore = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "delete") {
          return async (): Promise<boolean> => false;
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as unknown as MemoryStore;
    await sweepLegacyOperationalLessons(deathAfterWrite, { fallbackAgentId: "agent-live" });

    // The real store, resumed. The fingerprint dedupe refreshes the native copy rather than appending.
    await sweepLegacyOperationalLessons(store, { fallbackAgentId: "agent-live" });

    const records = await store.list();
    const contents = records.map((record) => record.content).sort();
    // Same count and same distinct set as before the interrupted sweep: no loss, no surviving duplicate.
    expect(new Set(contents).size).toBe(distinctBefore);
    expect(contents).toHaveLength(distinctBefore);
    // The one record the sweep must never touch is still where the human put it.
    const workspace = await store.list("workspace");
    expect(workspace.map((record) => record.content)).toEqual(["TAUGHT POLICY: vendor invoices are net-45", "AVOID: never deploy on Fridays — the on-call rota is thin."]);
    for (const record of await store.list("agent")) {
      expect(record.metadata?.operationalLessonProtocol).toBe(OMEGA_OPERATIONAL_LESSON_PROTOCOL);
    }
  });

  it("is IDEMPOTENT: a second sweep finds nothing left to do", async () => {
    const store = await legacyStore();
    const first = await sweepLegacyOperationalLessons(store, { fallbackAgentId: "agent-live" });
    expect(first.migrated).toBe(7);
    const second = await sweepLegacyOperationalLessons(store, { fallbackAgentId: "agent-live" });
    expect(second.migrated).toBe(0);
    expect(second.candidates).toEqual([]);
    expect(second.alreadyMigrated).toBe(7);
  });

  // 30 sequential `put`s are 30 full read-merge-write cycles through the file lock, measured at
  // 3,976 ms against vitest's 5,000 ms default — a 20% margin, which is not a passing test, it is a
  // test that happens to pass on an idle machine. The budget is raised rather than the loop
  // shortened because the number 30 is the point: it is the concurrent-write case the D4 residual
  // was written from, and trimming it to make the clock fit would delete the evidence.
  it("collapses duplicates the pre-fix write path had already accumulated", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-lesson-sweep-dupes-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "chat-memory.json"));
    const content = "AVOID: command `file_list /` FAILED with error `permission denied` — try an alternative.";
    for (let index = 0; index < 30; index += 1) {
      await store.put({ scope: "workspace", workspaceId: "ws", content, tags: ["failure"], importance: 0.9,
        metadata: { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: "file_list", toolCallId: `legacy-${index}` } });
    }
    const result = await sweepLegacyOperationalLessons(store, { fallbackAgentId: "agent-live" });
    expect(result.migrated).toBe(30);
    expect(result.distinctAfter).toBe(1);
    // 30 byte-identical copies collapse to ONE record carrying an occurrence count of 30.
    const lessons = await store.list("agent");
    expect(lessons).toHaveLength(1);
    expect(lessons[0]?.metadata?.operationalLessonOccurrences).toBe(30);
    expect(await store.list("workspace")).toHaveLength(0);
  });
});
