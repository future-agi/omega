/**
 * S5 (round 0d): an operational lesson is merged only with the same lesson of the SAME tenancy.
 *
 * `recordOperationalLesson` refreshes a lesson it already holds: it writes a new record with the
 * occurrence count raised, then deletes the old copy. It used to find that copy over the administrator's
 * `list()` by agent id and fingerprint alone, so in a store shared by several workspaces or tenants the
 * second writer's lesson deleted the first one's copy and re-homed it. The legacy sweep did the same.
 *
 * Every lesson below is written through a store built the way the TUI builds it with `--memory-store`
 * (`packages/cli/src/chat/tui/live-controller.ts:5232-5237`): a `FileMemoryStore` with the graph on,
 * wrapped by the provenance stamper as writer `omega-chat`, one instance per TUI process, all on one file.
 * A TUI on a shared store names its workspace `<basename>-<first 12 hex of sha256(root)>`
 * (`resolveProjectId`, `packages/cli/src/chat/agent-runtime.ts:905-921`), so two checkouts called `app`
 * get two workspace ids. The lesson arguments are the ones the TUI passes (`live-controller.ts:6981-6988`).
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";
import { createProvenanceStampingMemoryStore, readMemoryProvenance } from "./memory-provenance.js";
import { operationalLessonFingerprint, recordOperationalLesson } from "./memory-operational-lessons.js";
import { sweepLegacyOperationalLessons } from "./memory-operational-lesson-sweep.js";
import type { JsonObject, MemoryRecord } from "./types.js";

/** The TUI's agent id, `CHAT_AGENT_ID` (`packages/cli/src/chat/agent-runtime.ts:38`). */
const CHAT_AGENT_ID = "omega-chat";
const CONTENT = "AVOID: command `npm test` FAILED with ETIMEDOUT; rerun it with --runInBand.";
/** The structured provenance core's `failureMemoryFromToolResult` puts on a lesson. */
const DISTILLED = { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: "shell" } as const;
type Tenancy = { readonly ownerId?: string; readonly orgId?: string; readonly sessionId?: string };

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** `resolveProjectId(["--memory-store", file], root)` with no `--project`: a shared store's workspace id. */
function sharedStoreWorkspaceId(root: string): string {
  const resolved = path.resolve(root);
  return `${path.basename(resolved)}-${createHash("sha256").update(resolved).digest("hex").slice(0, 12)}`;
}

/** One TUI process's handle on the shared file. */
function tuiStore(file: string): MemoryStore {
  return createProvenanceStampingMemoryStore(new FileMemoryStore(file, { graph: true }), {
    source: "conversation",
    writerAgentId: CHAT_AGENT_ID
  });
}

async function sharedStore() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s5-lessons-"));
  dirs.push(dir);
  const file = path.join(dir, "shared", "memory.json");
  return {
    file,
    w1: sharedStoreWorkspaceId(path.join(dir, "team-a", "app")),
    w2: sharedStoreWorkspaceId(path.join(dir, "team-b", "app")),
    onDisk: async (): Promise<MemoryRecord[]> => await new FileMemoryStore(file).list()
  };
}

/** The TUI's `recordOperationalLesson` call for one failed tool call, in `workspaceId`. */
function lesson(workspaceId: string, tenancy: Tenancy = {}) {
  return {
    content: CONTENT,
    tags: ["failure", "tool:shell"],
    importance: 0.9,
    metadata: { ...DISTILLED, toolCallId: "call-1" },
    agentId: CHAT_AGENT_ID,
    workspaceId,
    ...tenancy
  };
}

/** Recall the way an agent recalls its own lessons: the `agent` scope, as this agent, with these ids. */
async function recall(file: string, identity: { readonly workspaceId: string } & Tenancy): Promise<string[]> {
  const hits = await new FileMemoryStore(file).search({
    text: "npm test ETIMEDOUT runInBand",
    scopes: ["agent"],
    agentId: CHAT_AGENT_ID,
    ...identity
  });
  return hits.map((hit) => hit.record.id);
}

/** A lesson written before `recordOperationalLesson` existed: workspace scope, importance 0.9, no stamp. */
async function legacyLesson(store: MemoryStore, workspaceId: string, tenancy: Tenancy, toolCallId: string): Promise<MemoryRecord> {
  return await store.put({
    scope: "workspace",
    workspaceId,
    ...tenancy,
    content: CONTENT,
    tags: ["failure"],
    importance: 0.9,
    metadata: { ...DISTILLED, toolCallId }
  });
}

/** A copy of the lesson as `recordOperationalLesson` stores it, put directly so it exists at any base. */
async function nativeCopy(store: MemoryStore, workspaceId: string, tenancy: Tenancy, extra: JsonObject = {}): Promise<MemoryRecord> {
  return await store.put({
    scope: "agent",
    agentId: CHAT_AGENT_ID,
    workspaceId,
    ...tenancy,
    content: CONTENT,
    tags: ["operational-lesson", "failure"],
    importance: 0.45,
    metadata: {
      ...DISTILLED,
      toolCallId: "call-native",
      ...extra,
      operationalLessonProtocol: "omega-operational-lesson/v0",
      operationalLessonFingerprint: operationalLessonFingerprint(CONTENT),
      operationalLessonOccurrences: 3,
      expiresAt: "2099-01-01T00:00:00.000Z"
    }
  });
}

describe("S5: one lesson in two workspaces of a shared TUI store (--memory-store, agent omega-chat)", () => {
  it("W1 and W2 record the same lesson: both copies survive, each in its own workspace with its own provenance", async () => {
    const { file, w1, w2, onDisk } = await sharedStore();
    expect(w1).not.toBe(w2);
    expect(w1.startsWith("app-") && w2.startsWith("app-")).toBe(true);

    const inW1 = await recordOperationalLesson(tuiStore(file), lesson(w1));
    expect(inW1.outcome).toBe("stored");
    const inW2 = await recordOperationalLesson(tuiStore(file), lesson(w2));
    // Before S5: W2's write "refreshed" W1's copy (occurrences 2), deleted it, and the survivor named W2.
    expect(inW2).toMatchObject({ outcome: "stored", occurrences: 1 });

    const records = await onDisk();
    expect(records).toHaveLength(2);
    // W1's copy is exactly the record W1 wrote: same id, same updatedAt, same workspace, same count.
    expect(records.find((record) => record.id === inW1.record.id)).toEqual(inW1.record);
    expect(records.find((record) => record.id === inW2.record.id)).toMatchObject({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: w2 });
    for (const record of records) {
      expect(readMemoryProvenance(record)).toMatchObject({ source: "conversation", writerAgentId: CHAT_AGENT_ID });
      expect(record.metadata?.operationalLessonOccurrences).toBe(1);
    }
    // Each workspace recalls its own copy and not the other's.
    expect(await recall(file, { workspaceId: w1 })).toEqual([inW1.record.id]);
    expect(await recall(file, { workspaceId: w2 })).toEqual([inW2.record.id]);
  });

  it("interleaved writes from W1 and W2 refresh two lessons, each counting only its own workspace's observations", async () => {
    const { file, w1, w2, onDisk } = await sharedStore();
    for (const workspaceId of [w1, w2, w1, w2, w1]) {
      await recordOperationalLesson(tuiStore(file), lesson(workspaceId));
    }
    const records = await onDisk();
    expect(records.map((record) => [record.workspaceId, record.metadata?.operationalLessonOccurrences]).sort()).toEqual(
      [[w1, 3], [w2, 2]].sort()
    );
  });

  it("positive twin: the same lesson recorded twice in W1 is merged into one, as before", async () => {
    const { file, w1, onDisk } = await sharedStore();
    const first = await recordOperationalLesson(tuiStore(file), lesson(w1));
    const again = await recordOperationalLesson(tuiStore(file), lesson(w1));
    expect(again).toMatchObject({ outcome: "refreshed", occurrences: 2 });
    expect(again.record.id).not.toBe(first.record.id);

    const records = await onDisk();
    expect(records.map((record) => record.id)).toEqual([again.record.id]);
    expect(records[0]).toMatchObject({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: w1 });
    expect(readMemoryProvenance(records[0]!)).toMatchObject({ source: "conversation", writerAgentId: CHAT_AGENT_ID });
    expect(await recall(file, { workspaceId: w1 })).toEqual([again.record.id]);
  });
});

describe("S5: one lesson for two tenants of a shared store", () => {
  it("two orgs that reuse an agent and workspace id record the same lesson: both copies survive, each recalled only by its org", async () => {
    const { file, w1, onDisk } = await sharedStore();
    const acme = await recordOperationalLesson(tuiStore(file), lesson(w1, { orgId: "acme" }));
    const globex = await recordOperationalLesson(tuiStore(file), lesson(w1, { orgId: "globex" }));
    expect(globex).toMatchObject({ outcome: "stored", occurrences: 1 });

    const records = await onDisk();
    expect(records).toHaveLength(2);
    expect(records.find((record) => record.id === acme.record.id)).toEqual(acme.record);
    expect(acme.record).toMatchObject({ orgId: "acme", workspaceId: w1 });
    expect(records.find((record) => record.id === globex.record.id)).toMatchObject({ orgId: "globex", workspaceId: w1 });
    expect(await recall(file, { workspaceId: w1, orgId: "acme" })).toEqual([acme.record.id]);
    expect(await recall(file, { workspaceId: w1, orgId: "globex" })).toEqual([globex.record.id]);

    // Positive twin: each org's second observation refreshes its own copy only.
    const acmeAgain = await recordOperationalLesson(tuiStore(file), lesson(w1, { orgId: "acme" }));
    expect(acmeAgain).toMatchObject({ outcome: "refreshed", occurrences: 2 });
    const after = await onDisk();
    expect(after).toHaveLength(2);
    expect(after.find((record) => record.id === globex.record.id)).toEqual(globex.record);
    expect(after.find((record) => record.id === acmeAgain.record.id)).toMatchObject({ orgId: "acme" });
  });

  it.each<[string, Tenancy, Tenancy]>([
    ["user", { ownerId: "user-ana" }, { ownerId: "user-ben" }],
    ["organization", { orgId: "acme" }, { orgId: "globex" }],
    ["session", { sessionId: "session-1" }, { sessionId: "session-2" }]
  ])("a recall that names a different %s than the lesson does not return it", async (_label, own, other) => {
    const { file, w1 } = await sharedStore();
    const stored = await recordOperationalLesson(tuiStore(file), lesson(w1, own));
    expect(stored.record).toMatchObject({ workspaceId: w1, ...own });
    expect(await recall(file, { workspaceId: w1, ...own })).toEqual([stored.record.id]);
    expect(await recall(file, { workspaceId: w1, ...other })).toEqual([]);
  });

  it.each<[string, Tenancy, Tenancy]>([
    ["orgId", { orgId: "acme" }, { orgId: "globex" }],
    ["ownerId", { ownerId: "user-ana" }, { ownerId: "user-ben" }],
    ["sessionId", { sessionId: "session-1" }, { sessionId: "session-2" }],
    ["an orgId on one copy only", { orgId: "acme" }, {}],
    ["an ownerId on one copy only", {}, { ownerId: "user-ben" }]
  ])("copies that differ only in %s are two lessons: the second write neither deletes nor re-homes the first", async (_field, first, second) => {
    const { file, w1, onDisk } = await sharedStore();
    const one = await recordOperationalLesson(tuiStore(file), lesson(w1, first));
    const two = await recordOperationalLesson(tuiStore(file), lesson(w1, second));
    expect(two.outcome).toBe("stored");
    const records = await onDisk();
    expect(records).toHaveLength(2);
    expect(records.find((record) => record.id === one.record.id)).toEqual(one.record);
    expect(records.find((record) => record.id === two.record.id)).toMatchObject({ workspaceId: w1, ...second });
  });
});

describe("S5: the legacy sweep keeps each lesson in its own tenancy", () => {
  it("a migrated legacy lesson keeps its owner, org, workspace and session ids", async () => {
    const { file, w1, onDisk } = await sharedStore();
    const tenancy = { ownerId: "user-ana", orgId: "acme", sessionId: "session-1" };
    const source = await legacyLesson(tuiStore(file), w1, tenancy, "legacy-1");

    const result = await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: CHAT_AGENT_ID });
    expect(result).toMatchObject({ migrated: 1, failures: [] });
    const records = await onDisk();
    expect(records.map((record) => record.id)).not.toContain(source.id);
    expect(records).toHaveLength(1);
    // Before S5 the migrated copy dropped ownerId, orgId and sessionId, so every org naming the agent saw it.
    expect(records[0]).toMatchObject({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: w1, ...tenancy });
    expect(await recall(file, { workspaceId: w1, orgId: "globex" })).toEqual([]);
  });

  it("migrating one tenant's legacy lesson does not retire or re-home another tenant's copy of it", async () => {
    const { file, w1, onDisk } = await sharedStore();
    const globex = await nativeCopy(tuiStore(file), w1, { orgId: "globex" });
    const source = await legacyLesson(tuiStore(file), w1, { orgId: "acme" }, "legacy-1");

    const result = await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: CHAT_AGENT_ID });
    expect(result).toMatchObject({ migrated: 1, failures: [] });
    const records = await onDisk();
    expect(records).toHaveLength(2);
    expect(records.find((record) => record.id === globex.id)).toEqual(globex);
    expect(records.map((record) => record.id)).not.toContain(source.id);
    const acme = records.find((record) => record.id !== globex.id);
    expect(acme).toMatchObject({ scope: "agent", orgId: "acme", workspaceId: w1 });
    expect(acme?.metadata?.operationalLessonOccurrences).toBe(1);
  });

  it("another tenant's copy that names this tenant's legacy record as migrated does not get that record deleted", async () => {
    const { file, w1, onDisk } = await sharedStore();
    const source = await legacyLesson(tuiStore(file), w1, { orgId: "acme" }, "legacy-1");
    // A migration witness ("this copy is the migration of `source`") that sits in ANOTHER org's copy.
    const globex = await nativeCopy(tuiStore(file), w1, { orgId: "globex" }, {
      migratedRecordId: source.id,
      migratedFromScope: source.scope,
      migratedFromImportance: source.importance,
      migratedAt: "2026-10-01T00:00:00.000Z"
    });

    const result = await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: CHAT_AGENT_ID });
    expect(result.failures).toEqual([]);
    const records = await onDisk();
    // Before S5 the resume branch took globex's witness as acme's finished migration and deleted acme's
    // legacy record, leaving acme's lesson only inside globex's copy.
    expect(records.find((record) => record.id === globex.id)).toEqual(globex);
    const acme = records.filter((record) => record.orgId === "acme");
    expect(acme).toHaveLength(1);
    expect(acme[0]).toMatchObject({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: w1 });
    expect(acme[0]?.metadata?.migratedRecordId).toBe(source.id);
  });

  it("two tenants' legacy copies of one lesson become two lessons, and the sweep reports two distinct lessons", async () => {
    const { file, w1, onDisk } = await sharedStore();
    await legacyLesson(tuiStore(file), w1, { orgId: "acme" }, "legacy-acme");
    await legacyLesson(tuiStore(file), w1, { orgId: "globex" }, "legacy-globex");

    const result = await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: CHAT_AGENT_ID });
    expect(result).toMatchObject({ migrated: 2, distinctAfter: 2, failures: [] });
    const records = await onDisk();
    expect(records.map((record) => [record.orgId, record.scope, record.metadata?.operationalLessonOccurrences]).sort()).toEqual(
      [["acme", "agent", 1], ["globex", "agent", 1]]
    );
  });

  it.each<[string, Tenancy]>([
    ["a workspace only", {}],
    ["an org", { orgId: "acme" }]
  ])("positive twin: two legacy copies in one tenancy (%s) still collapse into one lesson", async (_label, tenancy) => {
    const { file, w1, onDisk } = await sharedStore();
    await legacyLesson(tuiStore(file), w1, tenancy, "legacy-1");
    await legacyLesson(tuiStore(file), w1, tenancy, "legacy-2");

    const result = await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: CHAT_AGENT_ID });
    expect(result).toMatchObject({ migrated: 2, distinctAfter: 1, failures: [] });
    const records = await onDisk();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: w1, ...tenancy });
    expect(records[0]?.metadata?.operationalLessonOccurrences).toBe(2);
  });
});
