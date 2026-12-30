import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/memory";
import {
  forgetUserFactsReport,
  planForgetTargets,
  rememberVerifiedUserFact,
  restoreForgottenRecords,
  searchProjectMemoryRecords,
  type MemoryProjectScope,
} from "./memory-operator.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const sessionA: MemoryProjectScope = { projectId: "proj-x", sessionId: "sess-a", agentId: "chat" };
const sessionB: MemoryProjectScope = { ...sessionA, sessionId: "sess-b" };

async function storeWithCopies(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-forget-sessions-"));
  roots.push(dir);
  const store = new FileMemoryStore(path.join(dir, "memory.json"));
  await rememberVerifiedUserFact(store, "I drive a green tractor", sessionA, "user");
  // The conversation records an earlier session wrote while the fact was recalled into its turn.
  for (const content of [
    "Known facts about the user:\n- I drive a green tractor\n\nWhat do I drive?",
    "You drive a green tractor.",
  ]) {
    await store.put({
      scope: "session",
      sessionId: sessionA.sessionId,
      workspaceId: sessionA.projectId,
      agentId: "chat",
      content,
      tags: ["conversation"],
      importance: 0.3,
    });
  }
  // Same words in another project, and in another chat of this project.
  await store.put({
    scope: "session",
    sessionId: "sess-other",
    workspaceId: "proj-other",
    agentId: "chat",
    content: "I drive a green tractor",
    tags: ["conversation"],
    importance: 0.3,
  });
  await store.put({
    scope: "session",
    sessionId: "sess-other",
    workspaceId: sessionA.projectId,
    agentId: "other-agent",
    content: "I drive a green tractor",
    tags: ["conversation"],
    importance: 0.3,
  });
  return store;
}

describe("/forget in a later session", () => {
  it("erases the fact and its exact or recalled copies in the project's other chats, and leaves a paraphrase", async () => {
    const store = await storeWithCopies();

    const plan = await planForgetTargets(store, "tractor", sessionB);
    expect(plan.direct.map((record) => record.content)).toEqual(["I drive a green tractor"]);
    // The recalled copy of session A and the exact words of another chat of this project, as the one line the preview gives them.
    expect(plan.derived.map((record) => record.content)).toEqual([
      "what memory kept of 2 messages that say it too (the messages stay in their chats)",
    ]);

    const report = await forgetUserFactsReport(store, "tractor", sessionB);
    expect(report.failed).toEqual([]);
    expect(report.erased.map((one) => one.content)).toEqual([
      "I drive a green tractor",
      "what memory kept of 2 messages that say it too (the messages stay in their chats)",
    ]);
    // What went, and what an undo brings back: the fact (of the whole project, no session) and those two messages.
    expect(
      (report.snapshots ?? [])
        .map(
          (record) =>
            `${record.workspaceId}/${record.sessionId ?? "project"}/${record.agentId}: ${record.content}`,
        )
        .sort(),
    ).toEqual([
      "proj-x/project/chat: I drive a green tractor",
      "proj-x/sess-a/chat: Known facts about the user:\n- I drive a green tractor\n\nWhat do I drive?",
      "proj-x/sess-other/other-agent: I drive a green tractor",
    ]);

    // The recalled copy and the exact words of another chat of this project go; an assistant's own paraphrase stays,
    // as in any other chat (forget-past-turns.test.ts). Another project's copy is never this project's.
    const left = (await store.list()).filter((record) => record.content.includes("tractor"));
    expect(
      left.map((record) => `${record.workspaceId}/${record.agentId}: ${record.content}`).sort(),
    ).toEqual([
      "proj-other/chat: I drive a green tractor",
      "proj-x/chat: You drive a green tractor.",
    ]);

    const restored = await restoreForgottenRecords(store, report.snapshots ?? [], sessionB);
    expect(restored.failed).toEqual([]);
    expect(
      (await searchProjectMemoryRecords(store, "tractor", sessionA))
        .map((record) => record.content)
        .sort(),
    ).toEqual([
      "I drive a green tractor",
      "Known facts about the user:\n- I drive a green tractor\n\nWhat do I drive?",
      "You drive a green tractor.",
    ]);
  });
});
