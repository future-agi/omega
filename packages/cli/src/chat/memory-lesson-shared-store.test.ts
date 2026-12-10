/**
 * S5 (round 0d): two `omega chat` launches that share one `--memory-store` keep their own copies of a lesson.
 *
 * Each launch builds its memory exactly as the TUI does (`tui/live-controller.ts:5232-5237`): a `FileMemoryStore`
 * at `resolveMemoryStorePath(args, root)` with the graph on, wrapped by the provenance stamper as `CHAT_AGENT_ID`,
 * and the workspace id `resolveProjectId(args, root)`. A failed tool call becomes a lesson through the same
 * `failureMemoryFromToolResult` and the same `recordOperationalLesson` arguments (`tui/live-controller.ts:6979-6988`).
 *
 * Before S5 the refresh matched an earlier copy by agent id and fingerprint only. Every launch's agent id is
 * `omega-chat`, so the second workspace's lesson deleted the first workspace's copy and took its place.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  FileMemoryStore,
  createProvenanceStampingMemoryStore,
  failureMemoryFromToolResult,
  readMemoryProvenance,
  recordOperationalLesson,
  type MemoryStore
} from "@omega/core";
import { CHAT_AGENT_ID, resolveMemoryStorePath, resolveProjectId } from "./agent-runtime.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** One TUI launch: `omega chat --memory-store <shared>` started in `workspaceRoot`. */
function launch(sharedStore: string, workspaceRoot: string) {
  const args = ["--memory-store", sharedStore];
  const rawMemory: MemoryStore = new FileMemoryStore(resolveMemoryStorePath(args, workspaceRoot), { graph: true });
  const memoryStore: MemoryStore = createProvenanceStampingMemoryStore(rawMemory, { source: "conversation", writerAgentId: CHAT_AGENT_ID });
  const workspaceId = resolveProjectId(args, workspaceRoot);
  return {
    workspaceId,
    /** What the TUI's `onToolResult` does for a failed tool call. */
    async failTool() {
      const lesson = failureMemoryFromToolResult({ id: "call-1", name: "shell", ok: false, content: "npm test: ETIMEDOUT after 120s" });
      if (lesson === undefined) throw new Error("the distiller kept no lesson for a failed shell call");
      return await recordOperationalLesson(memoryStore, {
        content: lesson.content,
        tags: [...lesson.tags],
        importance: lesson.importance,
        ...(lesson.metadata !== undefined ? { metadata: lesson.metadata } : {}),
        agentId: CHAT_AGENT_ID,
        workspaceId
      });
    }
  };
}

async function scratch() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s5-tui-"));
  dirs.push(dir);
  const shared = path.join(dir, "shared", "chat-memory.json");
  return { dir, shared, onDisk: async () => await new FileMemoryStore(shared).list() };
}

it("two checkouts named `app` on one --memory-store each keep their own copy of the same lesson", async () => {
  const { dir, shared, onDisk } = await scratch();
  const teamA = launch(shared, path.join(dir, "team-a", "app"));
  const teamB = launch(shared, path.join(dir, "team-b", "app"));
  expect(teamA.workspaceId).not.toBe(teamB.workspaceId);

  const inA = await teamA.failTool();
  const inB = await teamB.failTool();
  expect(inA.outcome).toBe("stored");
  expect(inB).toMatchObject({ outcome: "stored", occurrences: 1 });

  const records = await onDisk();
  expect(records).toHaveLength(2);
  expect(records.find((record) => record.id === inA.record.id)).toEqual(inA.record);
  expect(records.find((record) => record.id === inB.record.id)).toMatchObject({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: teamB.workspaceId });
  for (const record of records) {
    expect(readMemoryProvenance(record)).toMatchObject({ source: "conversation", writerAgentId: CHAT_AGENT_ID });
  }

  // Each launch's next failure refreshes its own copy, and only its own.
  const againA = await teamA.failTool();
  expect(againA).toMatchObject({ outcome: "refreshed", occurrences: 2 });
  const after = await onDisk();
  expect(after).toHaveLength(2);
  expect(after.find((record) => record.id === inB.record.id)).toEqual(inB.record);
  expect(after.find((record) => record.id === againA.record.id)?.workspaceId).toBe(teamA.workspaceId);
});

it("positive twin: the same failure twice in one checkout is one lesson seen twice", async () => {
  const { dir, shared, onDisk } = await scratch();
  const app = launch(shared, path.join(dir, "team-a", "app"));
  await app.failTool();
  const again = await launch(shared, path.join(dir, "team-a", "app")).failTool();
  expect(again).toMatchObject({ outcome: "refreshed", occurrences: 2 });
  expect((await onDisk()).map((record) => record.id)).toEqual([again.record.id]);
});
