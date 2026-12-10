import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaAgent } from "./create.js";
import { approval, config, provider } from "./delegated-approval.fixture.js";
import { agentId, call, cleanup, workspace } from "./phase3.fixture.js";
import { functionModel } from "@omega/core/testing";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentHandle } from "./types.js";

// review #2801 (P1): with delegated approvals the specialist runs inside the delegate's approval hook, before core's
// physical tool start. The enclosing delegate must still own its session tool-call slot before any child work, and
// that slot is charged exactly once across suspension and resume.
type BudgetOptions = CreateOmegaAgentOptions & { readonly delegatedApprovals?: "suspend"; readonly maxSessionToolCalls?: number };
const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); await cleanup(dirs); });
async function open(options: BudgetOptions) {
  const handle = await createOmegaAgent(options); handles.push(handle); return handle;
}
const storedToolCalls = async (root: string, id: string) =>
  (JSON.parse(await readFile(sessionPaths(root, id).state, "utf8")) as { readonly toolCalls?: number }).toolCalls;

describe("delegated approval session tool-call budget", () => {
  it("charges the delegate's last slot before the specialist can spend it on a write", async () => {
    const root = await workspace(dirs);
    const handle = await open({ ...config(root), provider: provider(), approval, maxSessionToolCalls: 1 });
    const result = await handle.run({ task: "Delegate the writing.", sessionId: "delegated-budget" });
    expect(result.status).toBe("budget_exhausted");
    await expect(readFile(path.join(root, "before.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await storedToolCalls(root, "delegated-budget")).toBe(1);
  });

  it("charges the delegate once across suspension and resume", async () => {
    const root = await workspace(dirs);
    // delegate + before + same + the approved write = 4 physical starts; a second delegate charge would exhaust 4.
    const handle = await open({ ...config(root), provider: provider(), approval, maxSessionToolCalls: 4 });
    const suspended = await handle.run({ task: "Delegate the writing.", sessionId: "delegated-once" });
    expect(suspended.status).toBe("suspended");
    // The specialist suspended inside the delegate's approval hook, so the delegate never physically started: only the
    // specialist's two physical writes (before + same) are persisted, never the delegate's reserved hold (review #3807/#3968).
    expect(await storedToolCalls(root, "delegated-once")).toBe(2);
    const resumed = await handle.run({ sessionId: "delegated-once", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { cw: true } } });
    expect(resumed.status).toBe("completed");
    expect(await readFile(path.join(root, "approved.txt"), "utf8")).toBe("approved exact effect");
    expect(await storedToolCalls(root, "delegated-once")).toBe(4);
  });

  // review #3487 (P1): a nested specialist may reuse its parent's call id. Each delegate's slot belongs to its own
  // invocation, so the inner delegate still claims before its leaf can spend the last slot.
  it("scopes the delegate slot to its own invocation when a nested specialist reuses the parent's call id", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ id: "nested-delegate-budget", respond(request) {
      const done = (id: string) => request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
      const who = agentId(request);
      if (who === "leaf") return done("w") ? "leaf done" : { toolCalls: [call("w", "file_write", { path: "leaf.txt", content: "leaf effect" })] };
      if (who === "coordinator") return done("d") ? "coordinator done" : { toolCalls: [call("d", "omega_delegate", { agent: "leaf", task: "Write the file." })] };
      return done("d") ? "main done" : { toolCalls: [call("d", "omega_delegate", { agent: "coordinator", task: "Delegate the write." })] };
    } });
    const handle = await open({ workspaceRoot: root, durableApprovals: true, delegatedApprovals: "suspend", provider, approval: () => true,
      maxModelCalls: 16, toolConcurrency: 1, maxSessionToolCalls: 2, delegation: { maxDepth: 2, subagents: [
        { name: "leaf", description: "Leaf", instructions: "Write files.", tools: ["file_write"] },
        { name: "coordinator", description: "Coordinator", instructions: "Delegate one step.", tools: ["file_write", "omega_delegate"] }] } });
    const result = await handle.run({ task: "Complete the work.", sessionId: "nested-budget" });
    expect(result.status).toBe("budget_exhausted");
    await expect(readFile(path.join(root, "leaf.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await storedToolCalls(root, "nested-budget")).toBe(2);
  });

  // review #3786 (P2): a reservation whose specialist never started (the run was cancelled first) is released, not
  // charged when the run ends.
  it("releases the delegate reservation when the run is cancelled before the specialist starts", async () => {
    const root = await workspace(dirs);
    const controller = new AbortController();
    const model = functionModel({ id: "cancel-before-specialist", respond(request) {
      if (agentId(request) === "writer") return "unreachable";
      return request.messages.some((m) => m.role === "tool") ? "main done" : { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "Write." })] };
    } });
    const handle = await open({ workspaceRoot: root, durableApprovals: true, delegatedApprovals: "suspend", provider: model, approval: () => true,
      maxSessionToolCalls: 5, delegation: { maxConcurrent: 1, subagents: [{ name: "writer", description: "w", instructions: "Write.", tools: ["file_write"], persistence: "session" }],
        history: { load: async () => { controller.abort(new Error("caller cancelled")); return undefined; }, save: async () => {} } } });
    const result = await handle.run({ task: "Delegate.", sessionId: "cancel-before", signal: controller.signal });
    expect(result.status).toBe("canceled");
    expect((await storedToolCalls(root, "cancel-before")) ?? 0).toBe(0);
  });

  // review #3786 (P2): a delegate whose specialist completed before a later same-turn suspension is charged exactly
  // once in total, and its replayed child write is neither re-executed nor charged again.
  it("charges a completed delegate once when a later call in its turn suspends and resumes", async () => {
    const root = await workspace(dirs);
    const model = functionModel({ id: "completed-then-suspend", respond(request) {
      const has = (id: string) => request.messages.some((m) => m.role === "tool" && m.toolCallId === id);
      if (agentId(request) === "writer") return has("w") ? "writer done" : { toolCalls: [call("w", "file_write", { path: "w.txt", content: "child" })] };
      return has("gate") ? "main done" : { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "Write." }), call("gate", "file_write", { path: "gate.txt", content: "g" })] };
    } });
    const handle = await open({ workspaceRoot: root, durableApprovals: true, delegatedApprovals: "suspend", provider: model, toolConcurrency: 1,
      approval: (request) => request.callId === "gate" ? "suspend" : true, maxSessionToolCalls: 10,
      delegation: { subagents: [{ name: "writer", description: "w", instructions: "Write.", tools: ["file_write"] }] } });
    const suspended = await handle.run({ task: "Delegate, then gate.", sessionId: "completed-replay" });
    expect(suspended.status).toBe("suspended");
    expect(await readFile(path.join(root, "w.txt"), "utf8")).toBe("child");
    // With toolConcurrency 1 core approves then executes each call in turn, so the delegate physically started (its hold
    // became its one charge) before the gate's approval suspended: delegate (1) + child write (1). An unstarted hold is
    // covered by "charges the delegate once across suspension and resume".
    expect(await storedToolCalls(root, "completed-replay")).toBe(2);
    await writeFile(path.join(root, "w.txt"), "observed after suspension");
    const resumed = await handle.run({ sessionId: "completed-replay", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { gate: true } } });
    expect(resumed.status).toBe("completed");
    expect(await readFile(path.join(root, "w.txt"), "utf8")).toBe("observed after suspension");
    expect(await readFile(path.join(root, "gate.txt"), "utf8")).toBe("g");
    // The replayed delegate's successful result reaches the parent's final model request.
    const last = model.requests.at(-1)!.messages.filter((m) => m.role === "tool");
    expect(last.find((m) => m.toolCallId === "d")?.content).toEqual(expect.stringContaining("writer done"));
    // delegate (1) + child write (1, before suspension) + gate (1)
    expect(await storedToolCalls(root, "completed-replay")).toBe(3);
  });

  // review #3807 (P2): a delegate whose preparation failed before its specialist started (invalid task), in a run
  // stopped before the delegate's physical start, is not charged.
  it("does not charge a delegate whose specialist never started when the run stops before its physical start", async () => {
    const root = await workspace(dirs);
    const controller = new AbortController();
    const model = functionModel({ id: "failed-prepare-then-stop", respond(request) {
      if (request.messages.some((m) => m.role === "tool")) return "main done";
      return { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "" }), call("gate", "file_write", { path: "gate.txt", content: "g" })] };
    } });
    const handle = await open({ workspaceRoot: root, durableApprovals: true, delegatedApprovals: "suspend", provider: model, toolConcurrency: 1, maxSessionToolCalls: 5,
      approval: (request) => { if (request.callId === "gate") { controller.abort(new Error("caller stopped")); return false; } return true; },
      delegation: { subagents: [{ name: "writer", description: "w", instructions: "Write.", tools: ["file_write"] }] } });
    const result = await handle.run({ task: "Delegate, then gate.", sessionId: "failed-prepare", signal: controller.signal });
    expect(result.status).toBe("canceled");
    expect((await storedToolCalls(root, "failed-prepare")) ?? 0).toBe(0);
  });
});
