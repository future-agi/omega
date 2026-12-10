/**
 * D4 REGRESSION TESTS — an operational lesson must not masquerade as institutional knowledge.
 *
 * Reproduced before fixing, with the pre-fix call
 * `put({ scope: "workspace", workspaceId, content, tags, importance: 0.9 })`:
 *
 *   30 identical failures  -> 31 records, 30 junk copies, 1 distinct string, 30 in the WORKSPACE scope,
 *                             importance 0.9 (identical to human-taught policy), 0 with any TTL.
 *   query = the junk topic -> 8 hits, ALL of them the same AVOID line: the entire recall budget spent on
 *                             one fact repeated.
 *
 * And in the owner's live `.omega/chat-memory.json`: 18% of records were AVOID junk, and those were the
 * ONLY importance-0.9 records in the store.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/memory/stores";
import { failureMemoryFromToolResult, FAILURE_LESSON_IMPORTANCE, SUCCESS_LESSON_IMPORTANCE } from "./embodied-failure-memory.js";
import {
  OPERATIONAL_LESSON_SCOPE,
  OPERATIONAL_LESSON_TAG,
  operationalLessonImportance,
  recordOperationalLesson
} from "@omega/memory/machinery";
import type { ToolResult } from "./types.js";

const TAUGHT_POLICY_IMPORTANCE = 0.9; // What the `remember` tool writes a human-taught fact at.
const FAILED_TOOL: ToolResult = {
  id: "call-1",
  name: "file_list",
  ok: false,
  content: "permission denied reading /vendor/invoices"
};

const dirs: string[] = [];
async function scratchStore(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-operational-lessons-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}
afterAll(async () => {
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

function lesson() {
  const distilled = failureMemoryFromToolResult(FAILED_TOOL);
  if (distilled === undefined) {
    throw new Error("The distiller must produce a lesson for a failed tool call with an error body.");
  }
  return distilled;
}

describe("D4: operational lessons are scoped, demoted, deduplicated and expiring", () => {
  it("writes ONE record for repeated identical failures and counts the occurrences", { timeout: 60_000 }, async () => {
    const store = await scratchStore();
    const distilled = lesson();
    let last;
    for (let index = 0; index < 30; index += 1) {
      last = await recordOperationalLesson(store, {
        content: distilled.content,
        tags: [...distilled.tags],
        importance: distilled.importance,
        agentId: "chat-agent",
        workspaceId: "ws"
      });
    }
    const junk = (await store.list()).filter((record) => record.content.startsWith("AVOID:"));
    expect(junk).toHaveLength(1); // Pre-fix: 30.
    expect(last?.occurrences).toBe(30);
    expect(last?.outcome).toBe("refreshed");
  });

  it("never lands in the workspace scope that holds taught policy", async () => {
    const store = await scratchStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "POLICY: vendor invoices are net-45",
      tags: ["user-fact"],
      importance: TAUGHT_POLICY_IMPORTANCE
    });
    const distilled = lesson();
    await recordOperationalLesson(store, {
      content: distilled.content,
      tags: [...distilled.tags],
      importance: distilled.importance,
      agentId: "chat-agent",
      workspaceId: "ws"
    });

    const junk = (await store.list()).filter((record) => record.content.startsWith("AVOID:"));
    expect(junk.map((record) => record.scope)).toEqual([OPERATIONAL_LESSON_SCOPE]);
    expect(junk.every((record) => record.tags.includes(OPERATIONAL_LESSON_TAG))).toBe(true);

    // A workspace-scoped recall — the query the chat turn actually runs — sees no machine chatter at all.
    const workspaceHits = await store.search({
      text: "file_list failed permission denied",
      scopes: ["workspace"],
      workspaceId: "ws"
    });
    expect(workspaceHits).toHaveLength(0); // Pre-fix: 5 hits, all the same AVOID line.
  });

  it("ranks strictly below human-taught policy while preserving failure > success", () => {
    const failure = operationalLessonImportance(FAILURE_LESSON_IMPORTANCE);
    const success = operationalLessonImportance(SUCCESS_LESSON_IMPORTANCE);
    expect(failure).toBeLessThan(TAUGHT_POLICY_IMPORTANCE);
    expect(success).toBeLessThan(TAUGHT_POLICY_IMPORTANCE);
    // The distiller's ordering claim survives the demotion rather than being flattened.
    expect(failure).toBeGreaterThan(success);
    // No caller can promote a lesson back into the taught-policy band.
    expect(operationalLessonImportance(1_000)).toBeLessThan(TAUGHT_POLICY_IMPORTANCE);
    expect(operationalLessonImportance(Number.NaN)).toBe(0);
  });

  it("stops being recalled once expired, with no sweeper run", async () => {
    const store = await scratchStore();
    const distilled = lesson();
    await recordOperationalLesson(store, {
      content: distilled.content,
      tags: [...distilled.tags],
      importance: distilled.importance,
      agentId: "chat-agent",
      now: () => Date.now() - 40 * 24 * 60 * 60 * 1000
    });
    const query = { text: "file_list failed permission denied", scopes: ["agent" as const], agentId: "chat-agent" };
    expect(await store.search(query)).toHaveLength(0); // Pre-fix: recalled forever (0 of 11 live records had a TTL).

    // Re-observing the failure refreshes the SAME record rather than adding a second copy.
    const refreshed = await recordOperationalLesson(store, {
      content: distilled.content,
      tags: [...distilled.tags],
      importance: distilled.importance,
      agentId: "chat-agent"
    });
    expect(refreshed.outcome).toBe("refreshed");
    expect(await store.list()).toHaveLength(1);
    expect(await store.search(query)).toHaveLength(1);
  });

  it("separates lessons by agent so one agent's chatter is not another's", async () => {
    const store = await scratchStore();
    const distilled = lesson();
    for (const agentId of ["agent-a", "agent-b"]) {
      await recordOperationalLesson(store, {
        content: distilled.content,
        tags: [...distilled.tags],
        importance: distilled.importance,
        agentId
      });
    }
    expect(await store.list()).toHaveLength(2);
    const onlyA = await store.search({
      text: "file_list failed permission denied",
      scopes: ["agent"],
      agentId: "agent-a"
    });
    expect(onlyA).toHaveLength(1);
    expect(onlyA[0]?.record.agentId).toBe("agent-a");
  });

  it("refuses an empty lesson instead of storing a contentless record", async () => {
    const store = await scratchStore();
    await expect(
      recordOperationalLesson(store, { content: "   ", tags: [], importance: 0.9, agentId: "chat-agent" })
    ).rejects.toThrow(/must have content/);
  });
});
