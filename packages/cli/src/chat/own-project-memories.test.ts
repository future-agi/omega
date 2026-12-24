import { InMemoryDurableRunStore, InMemoryMemoryStore, type AgentSpec } from "@omega/core";
import { beforeEach, describe, expect, it } from "vitest";
import { findForgetTargets } from "./memory-operator.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" },
};

/** One memory file used by two people, a chat that names no user, two projects and an organisation. */
let memory: InMemoryMemoryStore;
let sessions: InMemoryDurableRunStore;
type Put = Parameters<InMemoryMemoryStore["put"]>[0];

beforeEach(async () => {
  memory = new InMemoryMemoryStore();
  sessions = new InMemoryDurableRunStore();
  for (const [id, userId, projectId] of [
    ["chat-alice", "alice", "app"],
    ["chat-bob", "bob", "app"],
    ["chat-nobody", undefined, "app"],
    ["chat-other", undefined, "site"],
  ] as const) {
    await sessions.create({
      agent: AGENT,
      input: { input: "", sessionId: id, workspaceId: projectId },
      metadata: {
        chatSessionId: id,
        projectId,
        transcript: [{ role: "user", content: `prompt in ${id}` }],
        ...(userId !== undefined ? { userId } : {}),
      },
    });
  }
  const put = (content: string, scope: Put["scope"], fields: Partial<Put> = {}) =>
    memory.put({
      workspaceId: "app",
      agentId: AGENT.id,
      tags: [],
      importance: 0.5,
      content,
      scope,
      ...fields,
    });
  for (const [owner, fields] of [
    ["alice", { ownerId: "alice" }],
    ["bob", { ownerId: "bob" }],
    ["no owner", {}],
  ] as const) {
    await put(`workspace, ${owner}`, "workspace", fields);
    if ("ownerId" in fields) await put(`user, ${owner}`, "user", fields);
    await put(`agent, ${owner}`, "agent", fields);
    await put(`organisation, ${owner}`, "org", { orgId: "acme", ...fields });
  }
  await put("turn, alice", "session", { sessionId: "chat-alice", ownerId: "alice" });
  await put("turn, bob", "session", { sessionId: "chat-bob", ownerId: "bob" });
  for (const id of ["alice", "bob", "nobody", "pruned"]) {
    await put(`turn with no owner in the chat of ${id}`, "session", { sessionId: `chat-${id}` });
  }
  await put("workspace, other project", "workspace", { workspaceId: "site" });
  await put("user, alice, other project", "user", { workspaceId: "site", ownerId: "alice" });
  await put("turn, other project", "session", { workspaceId: "site", sessionId: "chat-other" });
  await put("agent, other project", "agent", { workspaceId: "site" });
});

const ALWAYS_KEPT = [
  "agent, alice",
  "agent, bob",
  "agent, no owner",
  "agent, other project",
  "organisation, alice",
  "organisation, bob",
  "organisation, no owner",
  "turn, bob",
  "turn, other project",
  "turn with no owner in the chat of bob",
  "user, alice, other project",
  "user, bob",
  "workspace, bob",
  "workspace, other project",
];
const contents = async () => (await memory.list()).map(({ content }) => content).sort();

/** Runs `/delete` lines in the chat of `userId`, as line mode does, and returns what each printed. */
async function deleteAs(
  userId: "alice" | undefined,
  ...lines: readonly string[]
): Promise<string[]> {
  const sessionId = `chat-${userId ?? "nobody"}`;
  const record = (await sessions.list()).find(
    ({ metadata }) => metadata?.chatSessionId === sessionId,
  )!;
  let written = "";
  const command = createSessionLifecycleSlashCommands({
    io: { stdout: { write: (text: string) => ((written += text), true) } },
    json: false,
    sessionStore: sessions,
    agent: AGENT,
    sessionId,
    projectId: "app",
    ...(userId !== undefined ? { userId } : {}),
    workspaceRoot: "/workspace",
    sessionRecordId: record.id,
    history: [],
    memory,
    afterArchive: async () => undefined,
    afterDelete: async () => {
      await sessions.update(record.id, { metadata: { ...record.metadata, transcript: [] } });
      return true;
    },
    afterResume: async () => undefined,
  }).find(({ name }) => name === "/delete")!;
  const texts: string[] = [];
  for (const line of lines) {
    written = "";
    await command.run(line, {});
    texts.push(written);
  }
  return texts;
}

describe("/delete --all in a memory file that others use too", () => {
  it("deletes what is the person's own and nothing of anyone else", async () => {
    const [preview, receipt] = await deleteAs("alice", "/delete --all", "/delete --all confirm");
    expect(await contents()).toEqual(
      [
        ...ALWAYS_KEPT,
        "turn with no owner in the chat of nobody",
        "turn with no owner in the chat of pruned",
        "workspace, no owner",
      ].sort(),
    );
    const how =
      "To remove one: omega memory list, then omega memory delete <id> --erase, both with --store .omega/chat-memory.json.";
    expect(preview).toContain("1 session and 4 memory records");
    expect(preview).toContain(
      `  7 shared organisation, agent and workspace facts would be kept. ${how}\n`,
    );
    expect(receipt).toContain("1/1 session cleared and 4/4 memory records erased");
    const ownerless =
      "they can be another person's. To remove them: /delete --all confirm in a chat without --user.";
    expect(preview).toContain(`  3 memories without an owner would be kept: ${ownerless}\n`);
    expect(receipt).toContain(`  3 memories without an owner are kept: ${ownerless}\n`);
    expect(receipt, "a longer text of a kept fact is no leftover").not.toContain(
      "could not be verified",
    );
    expect(receipt).toContain(
      `  7 shared organisation, agent and workspace facts are kept. ${how}\n`,
    );
  });

  it("does the same in a chat that names no user", async () => {
    const [text] = await deleteAs(undefined, "/delete --all confirm --json");
    expect(await contents()).toEqual(
      [
        ...ALWAYS_KEPT,
        "turn with no owner in the chat of alice",
        "turn, alice",
        "user, alice",
        "workspace, alice",
      ].sort(),
    );
    expect(JSON.parse(text!).delete).toMatchObject({
      memoryMatched: 3,
      memoryDeleted: 3,
      sharedMemoryKept: 8,
    });
    expect(JSON.parse(text!).delete).not.toHaveProperty("ownerlessMemoryKept");
  });

  it("deletes a workspace fact with no owner that names one of the person's chats", async () => {
    await memory.put({
      workspaceId: "app",
      agentId: AGENT.id,
      tags: [],
      importance: 0.5,
      content: "workspace, no owner, in the chat of alice",
      scope: "workspace",
      sessionId: "chat-alice",
    });
    const [text] = await deleteAs("alice", "/delete --all confirm --json");
    expect(await contents()).not.toContain("workspace, no owner, in the chat of alice");
    expect(JSON.parse(text!).delete).toMatchObject({ memoryDeleted: 5, ownerlessMemoryKept: 3 });
  });

  it("says nothing about shared facts when there are none", async () => {
    for (const { id, scope, ownerId } of await memory.list()) {
      if (["agent", "org"].includes(scope) || ownerId === "bob") await memory.delete(id);
    }
    const [text] = await deleteAs("alice", "/delete --all confirm");
    expect(text).toContain("4/4 memory records erased");
    expect(text).not.toContain("shared");
  });
});

it("/forget finds no fact of another person, project, agent or organisation", async () => {
  const fact = (content: string, scope: Put["scope"], fields: Partial<Put>) =>
    memory.put({
      workspaceId: "app",
      agentId: AGENT.id,
      importance: 0.5,
      tags: ["user-fact"],
      metadata: { source: "user-fact" },
      content,
      scope,
      ...fields,
    });
  await fact("quokka of alice", "user", { ownerId: "alice" });
  await fact("quokka of the workspace", "workspace", {});
  await fact("quokka of bob", "user", { ownerId: "bob" });
  await fact("quokka of bob in the workspace", "workspace", { ownerId: "bob" });
  await fact("quokka of the agent", "agent", {});
  await fact("quokka of the organisation", "org", { orgId: "acme" });
  await fact("quokka of another project", "workspace", { workspaceId: "site" });
  const found = async (userId?: string) =>
    (
      await findForgetTargets(memory, "quokka", {
        projectId: "app",
        sessionId: "chat",
        agentId: AGENT.id,
        ...(userId !== undefined ? { userId } : {}),
      })
    )
      .map(({ content }) => content)
      .sort();
  expect(await found("alice")).toEqual(["quokka of alice", "quokka of the workspace"]);
  expect(await found()).toEqual(["quokka of the workspace"]);
});
