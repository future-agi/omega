import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/memory";
import { InMemoryMemoryStore } from "@omega/core";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import {
  planForgetTargets,
  rememberVerifiedUserFact,
  searchProjectMemoryRecords,
  type MemoryProjectScope
} from "./memory-operator.js";
import { resolveTuiSlash } from "./tui/slash.js";
import type { ChatCommandIo } from "./types.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { saveChatPlanFile } from "./plan-file.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function makeScope(): MemoryProjectScope {
  return { projectId: "proj-forget", sessionId: "sess-forget", agentId: "chat" };
}

function makeIo(confirmResult?: boolean) {
  const chunks: string[] = [];
  let confirmCalls = 0;
  const io: ChatCommandIo = {
    stdout: { write: (t: string) => { chunks.push(t); return true; } },
    ...(confirmResult !== undefined
      ? {
          confirm: async () => {
            confirmCalls += 1;
            return confirmResult;
          }
        }
      : {})
  };
  return { io, text: () => chunks.join(""), clear: () => { chunks.length = 0; }, confirmCalls: () => confirmCalls };
}

describe("/forget exact /recall parity, preview + confirmation, --yes, and undo", () => {
  it("tells the chat when it has erased something, and only then", async () => {
    const memory = new InMemoryMemoryStore();
    const scope = makeScope();
    await rememberVerifiedUserFact(memory, "Apple boxes need green labels", scope, "user");
    let erased = 0;
    const command = createMemoryTransparencySlashCommand({ memory, ...scope, json: false, io: makeIo().io, onErased: () => { erased += 1; } });
    for (const line of ["/forget plum crates --yes", "/forget green labels"]) await command.run(line, {});
    expect(erased).toBe(0);
    await command.run("/forget confirm", {});
    expect(erased).toBe(1);
    expect(await memory.list()).toEqual([]);
    const rule = await memory.put({ scope: "workspace", workspaceId: scope.projectId, agentId: scope.agentId, content: "Label every box", tags: ["convention"], importance: 1 });
    for (const line of ["/rollback no-such-id", `/rollback ${rule.id} --dry-run`]) await command.run(line, {});
    expect(erased).toBe(1);
    await command.run(`/rollback ${rule.id}`, {});
    expect(erased).toBe(2);
    expect(await memory.list()).toEqual([]);
  });

  it("names the plan file and the running goal that still hold the forgotten text, and changes neither", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-forget-plan-"));
    roots.push(workspaceRoot);
    const scope = makeScope();
    const save = async (goal: string, session = scope.sessionId): Promise<string> =>
      (await saveChatPlanFile({ kind: "omega-chat-plan/v0", goal, steps: [{ id: 1, title: "Start", intent: "start", risk: "low", reversible: true, reversibility: "yes" }] }, session, workspaceRoot))!;
    let goal: string | undefined;
    const forget = async (line: string, json = false): Promise<string> => {
      const memory = new InMemoryMemoryStore();
      await rememberVerifiedUserFact(memory, "Apple boxes need green labels", scope, "user");
      const cap = makeIo();
      await createMemoryTransparencySlashCommand({ memory, ...scope, json, io: cap.io, workspaceRoot, getRunningGoal: () => goal }).run(line, {});
      return cap.text();
    };
    const goalLine = "the running goal still uses it; /goal stop ends it";
    await save("Order green labels", "another-session");
    expect(await forget("/forget green labels --yes")).not.toMatch(/still (?:uses|holds)/u); // no plan, no goal
    const file = await save("Paint the fence");
    goal = "Paint the fence";
    expect(await forget("/forget green labels --yes")).not.toMatch(/still (?:uses|holds)/u);
    await save("Order green labels");
    const before = await readFile(file, "utf8");
    const planLine = `the plan file still holds it; /forget does not change that file: ${file}`;
    const answer = await forget("/forget green labels --yes");
    expect(answer).toContain("forgot 1 fact(s)");
    expect(answer).toContain(planLine);
    expect(answer).not.toContain(goalLine);
    goal = "See that apple boxes need green stickers"; // most of the fact, not the words asked for
    expect(await forget("/forget green labels --yes")).toContain(goalLine);
    goal = "Order green labels";
    expect(JSON.parse(await forget("/forget green labels --yes", true))).toMatchObject({ count: 1, stillUsed: [goalLine, planLine] });
    goal = "Count the plum crates";
    await save(goal);
    const nothing = await forget("/forget plum crates"); // not in memory, so there is nothing to confirm
    expect(nothing).toContain("Nothing matching");
    expect(nothing).toContain(goalLine);
    expect(nothing).toContain(planLine);
    await save("Order green labels");
    expect(await readFile(file, "utf8")).toBe(before);
    const memory = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(memory, "Apple boxes need green labels", scope, "user");
    const cap = makeIo();
    const command = createMemoryTransparencySlashCommand({ memory, ...scope, json: false, io: cap.io, getActiveGoal: () => "Order green labels" });
    await command.run("/forget green labels --yes", {});
    expect(cap.text()).toContain("the active goal still uses it; /goal clear ends it");
  });

  it("names in the answer of the forget tool what still holds the text", async () => {
    const memory = new InMemoryMemoryStore();
    const scope = makeScope();
    const goal = ["the active goal still uses it; /goal clear ends it"];
    const fact = "Apple boxes need green labels";
    const forget = async (lines: readonly string[]) => {
      await rememberVerifiedUserFact(memory, fact, scope, "user");
      const tools = createChatMemoryTools({ memory, workspaceId: scope.projectId, agentId: scope.agentId, stillUsed: (erased) => erased[0]?.content === fact ? lines : [] });
      return tools.find((tool) => tool.name === "forget")!.execute({ query: fact }, {} as never);
    };
    expect(await forget(goal)).toMatchObject({ ok: true, forgotten: 1, stillUsed: goal, note: expect.stringContaining(goal[0]!) });
    expect(await forget([])).not.toHaveProperty("stillUsed");
  });

  it("erases only the exact /recall match, previews before erasing, and restores on /forget undo", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-forget-forget-"));
    roots.push(dir);
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    const scope = makeScope();

    await rememberVerifiedUserFact(store, "Apple boxes need green labels", scope, "user");
    await rememberVerifiedUserFact(store, "Pear crates need blue labels", scope, "user");
    await rememberVerifiedUserFact(store, "Store bananas upright", scope, "user");
    // Cascade probe: unrelated lesson sharing 3 words ("Apple", "boxes", "need") with the erased fact.
    await store.put({
      scope: "workspace",
      workspaceId: scope.projectId,
      agentId: scope.agentId,
      kind: "procedural",
      content: "Apple boxes need stacking",
      tags: ["lesson"],
      importance: 0.7,
      metadata: { source: "dreaming-engine" }
    });

    // Strict /recall parity: /forget targets MUST be a subset of /recall results.
    const recalled = await searchProjectMemoryRecords(store, "green labels", scope);
    const recalledIds = new Set(recalled.map((r) => r.id));
    const plan = await planForgetTargets(store, "green labels", scope);
    expect(plan.all.map((r) => r.content)).toEqual(["Apple boxes need green labels"]);
    for (const target of plan.all) {
      expect(recalledIds.has(target.id)).toBe(true);
    }

    // Preview without --yes erases NOTHING.
    const cap = makeIo();
    const cmd = createMemoryTransparencySlashCommand({
      io: cap.io,
      json: false,
      memory: store,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      agentId: scope.agentId
    });
    await cmd.run("/forget green labels", undefined as never);
    expect(cap.text()).toContain("preview");
    expect(cap.text()).toContain("Apple boxes need green labels");
    expect(cap.text()).not.toContain("Pear crates need blue labels");
    expect((await store.list("workspace")).length).toBe(4);

    // /forget confirm executes the previewed erase, leaving blue labels and the unrelated lesson intact.
    cap.clear();
    await cmd.run("/forget confirm", undefined as never);
    const afterErase = (await store.list("workspace")).map((r) => r.content);
    expect(afterErase).not.toContain("Apple boxes need green labels");
    expect(afterErase).toContain("Pear crates need blue labels");
    expect(afterErase).toContain("Store bananas upright");
    expect(afterErase).toContain("Apple boxes need stacking");

    // Persistence across fresh FileMemoryStore reload.
    const reloaded = new FileMemoryStore(storeFile);
    expect((await reloaded.list("workspace")).map((r) => r.content)).not.toContain("Apple boxes need green labels");

    // /forget undo restores the erased fact.
    cap.clear();
    await cmd.run("/forget undo", undefined as never);
    expect(cap.text()).toContain("Restored 1 forgotten fact");
    expect((await store.list("workspace")).map((r) => r.content)).toContain("Apple boxes need green labels");
  });

  it("asks interactive io.confirm before erasing and aborts on decline", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-forget-confirm-"));
    roots.push(dir);
    const store = new FileMemoryStore(path.join(dir, "memory.json"));
    const scope = makeScope();
    await rememberVerifiedUserFact(store, "Apple boxes need green labels", scope, "user");

    const declineIo = makeIo(false);
    const cmdDecline = createMemoryTransparencySlashCommand({
      io: declineIo.io,
      json: false,
      memory: store,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      agentId: scope.agentId
    });
    await cmdDecline.run("/forget green labels", undefined as never);
    expect(declineIo.confirmCalls()).toBe(1);
    expect(declineIo.text()).toContain("Cancelled");
    expect((await store.list("workspace")).length).toBe(1);

    const approveIo = makeIo(true);
    const cmdApprove = createMemoryTransparencySlashCommand({
      io: approveIo.io,
      json: false,
      memory: store,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      agentId: scope.agentId
    });
    await cmdApprove.run("/forget green labels", undefined as never);
    expect(approveIo.confirmCalls()).toBe(1);
    expect((await store.list("workspace")).length).toBe(0);
  });

  it("parses TUI /forget --yes, confirm, cancel, undo, and dedicated /help forget", () => {
    expect(resolveTuiSlash("/forget green labels --yes")).toEqual({ kind: "forget", query: "green labels", yes: true });
    expect(resolveTuiSlash("/forget confirm")).toEqual({ kind: "forget", confirm: true });
    expect(resolveTuiSlash("/forget cancel")).toEqual({ kind: "forget", cancel: true });
    expect(resolveTuiSlash("/forget undo")).toEqual({ kind: "forget", undo: true });
    const helpAction = resolveTuiSlash("/help forget");
    expect(helpAction.kind).toBe("usage");
    if (helpAction.kind === "usage") {
      expect(helpAction.command).toBe("/forget");
      expect(helpAction.text).toContain("--yes");
      expect(helpAction.text).toContain("undo");
    }
  });
});
