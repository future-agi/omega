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
  // Same words in another project and for another agent: never this project's copies.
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
  it("erases the fact's copies that earlier sessions of the same project stored", async () => {
    const store = await storeWithCopies();

    const plan = await planForgetTargets(store, "tractor", sessionB);
    expect(plan.direct.map((record) => record.content)).toEqual(["I drive a green tractor"]);
    expect(plan.derived.map((record) => record.sessionId)).toEqual(["sess-a", "sess-a"]);

    const report = await forgetUserFactsReport(store, "tractor", sessionB);
    expect(report.failed).toEqual([]);
    expect(report.erased).toHaveLength(3);
    expect(await searchProjectMemoryRecords(store, "tractor", sessionA)).toEqual([]);

    const left = (await store.list()).filter((record) => record.content.includes("tractor"));
    expect(left.map((record) => `${record.workspaceId}/${record.agentId}`).sort()).toEqual([
      "proj-other/chat",
      "proj-x/other-agent",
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
