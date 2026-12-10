import { afterEach, describe, expect, it, vi } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { Message } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import type { OmegaAgentDelegationOptions } from "./extension-types.js";
import { agentId, call, cleanup, toolText, within, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const MAIN = "omega-agents-application";
const worker = { name: "analyst", description: "Examines supplied tasks", instructions: "Use only your own conversation." };
type History = NonNullable<OmegaAgentDelegationOptions["history"]>;
function historyPort() {
  const rows = new Map<string, readonly Message[]>();
  const keyOf = (key: Parameters<History["load"]>[0]) => JSON.stringify([key.parentSessionId, key.specialist]);
  const load = vi.fn<History["load"]>(async (key) => structuredClone(rows.get(keyOf(key)) ?? []));
  const save = vi.fn<History["save"]>(async (key, messages) => { rows.set(keyOf(key), structuredClone(messages)); });
  return { rows, load, save };
}
const users = (messages: readonly Message[]) => messages.filter((m) => m.role === "user").map((m) => m.content);

// The host supplies storage; these tests exercise the real registered-child app path, without a live provider.
describe("session-persistent specialist history", () => {
  it("restores the first exchange and paired tool results on a second serial delegation", async () => {
    const history = historyPort();
    let mainCalls = 0, childCalls = 0;
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) {
        mainCalls++;
        return mainCalls <= 2 ? { toolCalls: [call(`delegate-${mainCalls}`, "omega_delegate", {
          agent: worker.name, task: mainCalls === 1 ? "Remember synthetic lilac." : "Which synthetic color?" })] } : "Parent finished.";
      }
      childCalls++;
      expect(JSON.stringify(request.messages)).not.toContain("PRIVATE PARENT TASK");
      if (childCalls === 1) {
        expect(users(request.messages)).toEqual(["Remember synthetic lilac."]);
        return { toolCalls: [call("child-list", "file_list", { path: "." })] };
      }
      if (childCalls === 2) return "Noted synthetic lilac.";
      expect(users(request.messages)).toEqual(["Remember synthetic lilac.", "Which synthetic color?"]);
      expect(request.messages.some((m) => m.role === "assistant" && m.content === "Noted synthetic lilac.")).toBe(true);
      expect(request.messages.some((m) => m.role === "assistant" && m.toolCalls?.some((c) => c.id === "child-list"))).toBe(true);
      expect(request.messages.some((m) => m.role === "tool" && m.toolCallId === "child-list")).toBe(true);
      return "The synthetic color is lilac.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [{ ...worker, persistence: "session" }], maxConcurrent: 1, history } });
    try {
      const result = await handle.run({ task: "PRIVATE PARENT TASK: delegate twice.", sessionId: "parent-a" });
      expect(result.status).toBe("completed");
      expect(result.delegations?.map((r) => r.output)).toEqual(["Noted synthetic lilac.", "The synthetic color is lilac."]);
      expect(childCalls).toBe(3);
      expect(history.load.mock.calls.map(([key]) => key)).toEqual([
        { parentSessionId: "parent-a", specialist: "analyst" }, { parentSessionId: "parent-a", specialist: "analyst" }]);
      expect(history.save).toHaveBeenCalledTimes(2);
      const stored = history.rows.get(JSON.stringify(["parent-a", "analyst"]))!;
      expect(users(stored)).toEqual(["Remember synthetic lilac.", "Which synthetic color?"]);
      expect(stored.some((m) => m.role === "system" || m.role === "developer")).toBe(false);
    } finally { await handle.close(); }
  });

  it("continues across handles but isolates both parent sessions and specialist names", async () => {
    const history = historyPort();
    let mainCalls = 0, childCalls = 0;
    const tasks = ["First exchange.", "Continue exchange.", "Other specialist.", "Other parent."];
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) {
        mainCalls++;
        const index = Math.floor((mainCalls - 1) / 2);
        return mainCalls % 2 === 1 ? { toolCalls: [call(`delegate-${index}`, "omega_delegate", {
          agent: index === 2 ? "other" : worker.name, task: tasks[index]! })] } : "Parent finished.";
      }
      const index = childCalls++;
      expect(users(request.messages)).toEqual(index === 1 ? [tasks[0], tasks[1]] : [tasks[index]]);
      if (index === 1) expect(request.messages.some((m) => m.role === "assistant" && m.content === "Answer 0.")).toBe(true);
      return `Answer ${index}.`;
    } });
    const options = { provider, workspaceRoot: await workspace(dirs), memory: false as const, delegation: {
      subagents: [{ ...worker, persistence: "session" as const }, { ...worker, name: "other", persistence: "session" as const }], maxConcurrent: 1, history } };
    const first = await createOmegaAgent(options);
    try { expect((await first.run({ task: "Delegate.", sessionId: "parent-a" })).status).toBe("completed"); }
    finally { await first.close(); }
    const next = await createOmegaAgent(options);
    try {
      for (const sessionId of ["parent-a", "parent-a", "parent-b"]) {
        const result = await next.run({ task: "Delegate.", sessionId });
        expect(result.status).toBe("completed");
        expect(result.delegations?.[0]?.status).toBe("completed");
      }
      expect(childCalls).toBe(4);
      expect(history.rows.size).toBe(3);
      expect(users(history.rows.get(JSON.stringify(["parent-b", "analyst"]))!)).toEqual(["Other parent."]);
    } finally { await next.close(); }
  });

  it("keeps undeclared persistence stateless and never accesses the supplied history port", async () => {
    const history = historyPort();
    let mainCalls = 0, childCalls = 0;
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) {
        mainCalls++;
        return mainCalls <= 2 ? { toolCalls: [call(`delegate-${mainCalls}`, "omega_delegate", {
          agent: worker.name, task: `Task ${mainCalls}.` })] } : "Parent finished.";
      }
      childCalls++;
      expect(users(request.messages)).toEqual([`Task ${childCalls}.`]);
      expect(request.messages.filter((m) => m.role !== "system")).toHaveLength(1);
      expect(JSON.stringify(request.messages)).toContain("You see only this task, not the parent's conversation.");
      return `Answer ${childCalls}.`;
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [worker], history } });
    try {
      const result = await handle.run("Delegate twice.");
      expect(result.delegations?.map((r) => r.status)).toEqual(["completed", "completed"]);
      expect(childCalls).toBe(2);
      expect(history.load).not.toHaveBeenCalled();
      expect(history.save).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it.each([
    { maxConcurrent: undefined, maxDepth: 1 },
    { maxConcurrent: 2, maxDepth: 1 },
    { maxConcurrent: 1, maxDepth: 2 }
  ])("refuses parallel or nested persistence before model dispatch (%j)", async (limits) => {
    const provider = functionModel({ respond: () => "Never called." });
    await expect(createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [{ ...worker, persistence: "session" }], history: historyPort(), ...limits } }))
      .rejects.toThrow(/session.*(?:maxConcurrent|maxDepth).*1/);
    expect(provider.calls).toBe(0);
  });

  it("requires a host history port instead of silently falling back to stateless", async () => {
    const provider = functionModel({ respond: () => "Never called." });
    await expect(createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [{ ...worker, persistence: "session" }], maxConcurrent: 1 } }))
      .rejects.toThrow(/session.*history/);
    expect(provider.calls).toBe(0);
  });

  it("bounds oversized completed exchanges before saving and restores only retained exchanges", async () => {
    const history = { ...historyPort(), maxExchanges: 1, maxBytes: 1024 };
    let mainCalls = 0, childCalls = 0;
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) {
        mainCalls++;
        return mainCalls <= 3 ? { toolCalls: [call(`delegate-${mainCalls}`, "omega_delegate", {
          agent: worker.name, task: `Task ${mainCalls}.` })] } : "Parent finished.";
      }
      childCalls++;
      expect(users(request.messages)).toEqual(childCalls === 3 ? ["Task 2.", "Task 3."] : [`Task ${childCalls}.`]);
      return childCalls === 1 ? "x".repeat(1200) : `Answer ${childCalls}.`;
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [{ ...worker, persistence: "session" }], maxConcurrent: 1, history } });
    try {
      const result = await handle.run({ task: "Delegate three times.", sessionId: "bounded" });
      expect(result.delegations?.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);
      expect(childCalls).toBe(3);
      expect(history.save.mock.calls[0]?.[1]).toEqual([]);
      for (const [, messages] of history.save.mock.calls) expect(Buffer.byteLength(JSON.stringify(messages), "utf8")).toBeLessThanOrEqual(1024);
      expect(users(history.rows.get(JSON.stringify(["bounded", "analyst"]))!)).toEqual(["Task 3."]);
    } finally { await handle.close(); }
  });

  it.each(["load", "save"] as const)("reports a history %s failure without claiming the delegation completed", async (operation) => {
    const history = historyPort();
    history[operation].mockRejectedValue(new Error(`Synthetic history ${operation} failure`));
    let parentResult = "";
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) !== MAIN) return "Child answered.";
      if (!request.messages.some((m) => m.role === "tool")) return { toolCalls: [call("delegate", "omega_delegate", { agent: worker.name, task: "Task." })] };
      parentResult = toolText(request, "delegate"); return "Parent recovered.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [{ ...worker, persistence: "session" }], maxConcurrent: 1, history } });
    try {
      const result = await handle.run("Delegate once.");
      expect(result.delegations?.[0]).toMatchObject({ status: "failed", stop: "error", error: `Synthetic history ${operation} failure` });
      expect(parentResult).toContain(`Synthetic history ${operation} failure`);
      expect(provider.requests.filter((r) => agentId(r) !== MAIN)).toHaveLength(operation === "load" ? 0 : 1);
      if (operation === "load") expect(history.save).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it("cancels a pending history load without dispatching a child or saving later", async () => {
    const history = historyPort();
    const stop = new AbortController();
    let entered!: () => void, release!: (messages: readonly Message[]) => void;
    const loading = new Promise<void>((resolve) => { entered = resolve; });
    history.load.mockImplementation(async () => { entered(); return new Promise<readonly Message[]>((resolve) => { release = resolve; }); });
    const provider = functionModel({ respond: () => ({ toolCalls: [call("delegate", "omega_delegate", { agent: worker.name, task: "Task." })] }) });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false,
      delegation: { subagents: [{ ...worker, persistence: "session" }], maxConcurrent: 1, history } });
    try {
      const running = handle.run({ task: "Delegate.", signal: stop.signal });
      await within(loading, 5000, "history load");
      stop.abort(new Error("Synthetic cancellation"));
      expect((await within(running, 3000, "canceled history load")).status).toBe("canceled");
      release([]);
      expect(provider.requests.filter((r) => agentId(r) !== MAIN)).toHaveLength(0);
      expect(history.save).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });
});
