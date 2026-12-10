import { expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { memoryBlockTools, resolveWorkingMemory, workingMemoryUpdateTool } from "./memory-block-tools.js";
import { parseAgentSpec, validateAgentSpec } from "./schema.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const identity = async (s: string) => s;
function run(memory: JsonObject, fields: Record<string, unknown> = {}): ToolExecutionContext {
  return { agent: { id: "atlas", memory: { enabled: true, scopes: ["session", "user"], ...memory } },
    userId: "nora", sessionId: "a", workspaceId: "w", orgId: "o", screenMemoryBlockWrite: identity, ...fields } as unknown as ToolExecutionContext;
}

it("shared editors authorize the current pin and binding, enforce limits before and after screening, and audit success only", async () => {
  const store = new InMemoryMemoryStore();
  const block = await store.createBlock({ label: "memo", scope: "user", content: "aaa", limit: 8, ownerId: "nora", workspaceId: "w", agentIds: ["atlas"] });
  const [replace, append, rewrite] = memoryBlockTools({ store });
  const mem = { sharedBlockEditors: true, sharedBlockIds: [block.id] };
  for (const oldText of ["", "b", "aa"]) await expect(replace.execute({ blockId: block.id, oldText, newText: "x" }, run(mem))).rejects.toThrow();
  for (const ctx of [run({}), run({ sharedBlockIds: [block.id] }), run({ ...mem, workingMemory: false }), run(mem, { userId: undefined }), run(mem, { workspaceId: "z" }), run(mem, { screenMemoryBlockWrite: undefined }),
    run(mem, { screenMemoryBlockWrite: async () => "x".repeat(9) })]) await expect(append.execute({ blockId: block.id, text: "1" }, ctx)).rejects.toThrow();
  await expect(rewrite.execute({ blockId: block.id, content: "x".repeat(9) }, run(mem))).rejects.toThrow();
  await replace.execute({ blockId: block.id, oldText: "aaa", newText: "$&" }, run(mem));
  await append.execute({ blockId: block.id, text: "!" }, run(mem));
  expect((await store.listBlocks())[0]!.content === "$&!").toBe(true);
  await store.updateBlock(block.id, { readOnly: true });
  await expect(rewrite.execute({ blockId: block.id, content: "$&!" }, run(mem))).rejects.toThrow();
  expect((await store.listOperations({ kind: "block.update", actorUserId: "nora", actorAgentId: "atlas" })).length).toBe(2);
});

it("honors an independent store gate before editing or allocating when the runtime screen passes through", async () => {
  const store = new InMemoryMemoryStore({ writeGate: { screen({ content }) {
    const text = content.text!;
    const blocked = text === "deny";
    return { blocked, blockedBy: blocked ? ["fixture"] : [], verdict: "clean", findings: [], contradictions: [], guardMetadata: {},
      content: { text: text.replace("grow", "expanded").replace('"field"', '"other"').replace("mask", "safe") } };
  } } });
  // Administrative creation deliberately preserves the input, unlike the agent editors.
  const block = await store.createBlock({ label: "fixture", content: "deny", scope: "user", limit: 4 });
  const ctx = run({ sharedBlockEditors: true, unboundBlockEdits: true, sharedBlockIds: [block.id] });
  const [replace, append, rewrite] = memoryBlockTools({ store });
  const initial = await store.listOperations();
  await expect(replace.execute({ blockId: block.id, oldText: "y", newText: "y" }, ctx)).rejects.toThrow("write refused");
  await expect(append.execute({ blockId: block.id, text: "" }, ctx)).rejects.toThrow("write refused");
  await expect(rewrite.execute({ blockId: block.id, content: "grow" }, ctx)).rejects.toThrow("limit exceeded");
  const update = workingMemoryUpdateTool({ store });
  const managed = run({ workingMemory: { scope: "user" } });
  await expect(update.execute({ content: "deny" }, managed)).rejects.toThrow("write refused");
  const structured = run({ workingMemory: { scope: "user", schema: { type: "object", required: ["field"] } } });
  await expect(update.execute({ content: { field: 1 } }, structured)).rejects.toThrow("does not match its schema");
  expect(await store.listBlocks()).toEqual([block]);
  expect(await store.listOperations()).toEqual(initial);
  await rewrite.execute({ blockId: block.id, content: "mask" }, ctx);
  await update.execute({ content: "mask" }, managed);
  expect((await store.listBlocks()).map(({ content }) => content)).toEqual(["safe", "safe"]);
});

it("concurrent schema patches merge per user across sessions, without a partial write or schema bypass", async () => {
  const store = new InMemoryMemoryStore();
  const update = workingMemoryUpdateTool({ store });
  const schema = { type: "object", required: ["profile"], properties: { profile: { type: "object" } } };
  const mem = { workingMemory: { scope: "user", schema } };
  await expect(update.execute({ content: {} }, run(mem))).rejects.toThrow();
  await expect(update.execute({ content: { profile: {} } }, run(mem, { userId: undefined }))).rejects.toThrow();
  expect((await store.listBlocks()).length).toBe(0);
  await Promise.all([update.execute({ content: { profile: { a: 1, list: [1, 2] } } }, run(mem)),
    update.execute({ content: { profile: { b: 2 } } }, run(mem, { sessionId: "b" }))]);
  await update.execute({ content: { profile: { a: null, list: [3] } } }, run(mem));
  const [block] = await store.listBlocks();
  const profile = JSON.parse(block!.content).profile;
  expect(profile.b === 2 && !Object.hasOwn(profile, "a") && profile.list.length === 1 && profile.list[0] === 3).toBe(true);
  await expect(update.execute({ content: { profile: null } }, run(mem))).rejects.toThrow();
  await expect(update.execute({ content: { profile: {} } }, run(mem, { screenMemoryBlockWrite: async () => "{}" }))).rejects.toThrow();
  const rewrite = memoryBlockTools({ store })[2];
  await expect(rewrite.execute({ blockId: block!.id, content: "x" }, run({ ...mem, sharedBlockEditors: true, unboundBlockEdits: true, sharedBlockIds: [block!.id] }))).rejects.toThrow();
  expect((await store.listBlocks()).length).toBe(1);
  expect((await store.listOperations({ kind: "block.update" })).length).toBe(3);
  expect((await store.list()).length).toBe(0);
});

it("admits block reads and writes only with the connector's required organization identity", async () => {
  const policy = { scope: "session" as const, template: "seed" };
  const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
  const shared = await store.createBlock({ label: "shared", scope: "agent", content: "original", agentIds: ["atlas"] });
  const mem = { workingMemory: policy, sharedBlockIds: [shared.id] };
  const update = workingMemoryUpdateTool({ store });
  await update.execute({ content: "saved" }, run(mem));
  const before = await store.listBlocks();
  const inherited = Object.assign(Object.create({ orgId: "o" }), run(mem));
  delete inherited.orgId;
  for (const missing of [run(mem, { orgId: undefined }), inherited]) {
    for (const mode of ["lookup", "ensure"] as const) {
      await expect(resolveWorkingMemory(store, missing, policy, mode, identity)).rejects.toThrow();
    }
    await expect(update.execute({ content: "changed" }, missing)).rejects.toThrow();
    await expect(memoryBlockTools({ store })[1].execute({ blockId: shared.id, text: "changed" }, missing)).rejects.toThrow();
  }
  expect(await store.listBlocks()).toEqual(before);
  expect((await resolveWorkingMemory(store, run(mem), policy, "lookup", identity))?.content).toBe("saved");
  expect((await resolveWorkingMemory(store, run(mem, { orgId: "other" }), policy, "lookup", identity))?.content).toBe("seed");
  const single = new InMemoryMemoryStore();
  for (const scope of ["session", "user"] as const) {
    const p = { scope };
    const ctx = run({ workingMemory: p }, { orgId: undefined });
    await workingMemoryUpdateTool({ store: single }).execute({ content: scope }, ctx);
    expect((await resolveWorkingMemory(single, ctx, p, "lookup", identity))?.content).toBe(scope);
  }
});

it("lookup screens a deterministic seed without materializing it", async () => {
  const store = new InMemoryMemoryStore();
  const policy = { scope: "session" as const, template: "seed" };
  const ctx = run({ workingMemory: policy });
  const mask = async () => "masked";
  const seed = await resolveWorkingMemory(store, ctx, policy, "lookup", mask);
  const replay = await resolveWorkingMemory(store, ctx, policy, "lookup", mask);
  expect(seed?.version === 0 && seed.content === "masked" && seed.id === replay?.id).toBe(true);
  expect((await store.listBlocks()).length).toBe(0);
  await resolveWorkingMemory(store, ctx, policy, "ensure", mask);
  expect((await store.listBlocks()).filter((block) => block.content === "masked").length).toBe(1);
});

it("the portable spec accepts user/session policies and rejects invalid or ambiguous shapes", () => {
  const spec = (workingMemory: unknown) => ({ id: "atlas", name: "Atlas", instructions: "Help.", model: "echo",
    memory: { enabled: true, scopes: ["user"], workingMemory } });
  for (const valid of [false, { scope: "session", template: "" }, { scope: "user", schema: {} }]) {
    expect(JSON.stringify(parseAgentSpec(spec(valid)).memory) === JSON.stringify(spec(valid).memory)).toBe(true);
  }
  for (const invalid of [true, {}, { scope: "agent" }, { scope: "user", schema: [], template: "" }, { scope: "session", template: "", schema: {} }]) {
    expect(validateAgentSpec(spec(invalid)).ok).toBe(false);
  }
});

it("session, org, workspace, owner and namespace partition managed blocks; templates replace", async () => {
  const store = new InMemoryMemoryStore();
  const update = workingMemoryUpdateTool({ store });
  const mem = { workingMemory: { scope: "session", template: "seed" } };
  for (const fields of [{}, { sessionId: "b" }, { orgId: "p" }, { workspaceId: "v" }, { userId: "mira" }]) {
    await update.execute({ content: "draft" }, run(mem, fields));
  }
  await update.execute({ content: "draft" }, run({ ...mem, namespace: "other" }));
  await update.execute({ content: "next" }, run(mem, { screenMemoryBlockWrite: async () => "masked" }));
  const blocks = await store.listBlocks();
  expect(blocks.length).toBe(6);
  expect(blocks.filter((b) => b.content === "masked").length).toBe(1);
});
