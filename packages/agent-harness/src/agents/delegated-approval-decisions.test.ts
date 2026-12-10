import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { agentId, call, cleanup, toolText, workspace } from "./phase3.fixture.js";
import type { OmegaAgentHandle } from "./types.js";

const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((h) => h.close())); await cleanup(dirs); });
const write = (id: string, file: string) => call(id, "file_write", { path: file, content: file });
const delegate = (agent: string) => call(`delegate-${agent}`, "omega_delegate", { agent, task: "Perform the assigned work." });
const leaf = { name: "leaf", description: "Writer", instructions: "Write the file.", tools: ["file_write"] };
const sessionId = "decision-scope";

it.each(["root", "specialist"] as const)("#2802 preserves the %s turn's unconsumed denial when a nested approval suspends", async (owner) => {
  const root = await workspace(dirs);
  const provider = functionModel({ id: "nested-decisions", respond(request) {
    const agent = agentId(request);
    const has = (id: string) => request.messages.some((m) => m.role === "tool" && m.toolCallId === id);
    if (agent === "leaf") return has("b") ? "leaf done" : { toolCalls: [write("b", "leaf.txt")] };
    if (owner === "specialist" && agent !== "coordinator") {
      return has("delegate-coordinator") ? toolText(request, "delegate-coordinator") : { toolCalls: [delegate("coordinator")] };
    }
    // The leaf deliberately reuses b for a different write. Its approval must not replace the ancestor's denial.
    return has("b") ? toolText(request, "b") : { toolCalls: [write("a", "first.txt"), delegate("leaf"), write("b", "forbidden.txt")] };
  } });
  const asked: string[] = [];
  const handle = await createOmegaAgent({ workspaceRoot: root, durableApprovals: true, delegatedApprovals: "suspend",
    provider, maxModelCalls: 16, toolConcurrency: 1, delegation: { maxDepth: 2, subagents: [leaf,
      { name: "coordinator", description: "Coordinator", instructions: "Delegate one step.", tools: ["file_write", "omega_delegate"] }] },
    approval(request) {
      const file = String(request.arguments.path);
      asked.push(file);
      return file === "forbidden.txt" ? true : "suspend";
    } });
  handles.push(handle);
  const first = await handle.run({ sessionId, task: "Complete the work." });
  expect(first.pendingApproval?.agent).toBe(owner === "root" ? "main" : "coordinator");
  expect(first.pendingApproval?.requests.map((r) => r.callId)).toEqual(["a", "b"]);
  const second = await handle.run({ sessionId, resume: { approvalId: first.pendingApproval!.approvalId, decisions: { a: true, b: false } } });
  expect(second.pendingApproval).toMatchObject({ agent: "leaf", requests: [{ callId: "b", arguments: { path: "leaf.txt" } }] });
  expect(await readFile(path.join(root, "first.txt"), "utf8")).toBe("first.txt");
  const done = await handle.run({ sessionId, resume: { approvalId: second.pendingApproval!.approvalId, decisions: { b: true } } });
  expect(done.status).toBe("completed");
  expect(await readFile(path.join(root, "leaf.txt"), "utf8")).toBe("leaf.txt");
  await expect(readFile(path.join(root, "forbidden.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(done.output).toContain("rejected");
  expect(asked).toEqual(["first.txt", "leaf.txt"]);
});

it("#2803 requires a fresh decision for an identical child request in a later turn", async () => {
  const root = await workspace(dirs);
  const provider = functionModel({ id: "repeated-child-decision", respond(request) {
    if (agentId(request) !== "leaf") {
      return request.messages.some((m) => m.role === "tool") ? "parent done" : { toolCalls: [delegate("leaf")] };
    }
    const count = request.messages.filter((m) => m.role === "tool" && m.toolCallId === "repeat").length;
    return count === 2 ? "child done" : { toolCalls: [write("repeat", "repeat.txt")] };
  } });
  const handle = await createOmegaAgent({ workspaceRoot: root, provider, durableApprovals: true, delegatedApprovals: "suspend",
    toolConcurrency: 1, delegation: { subagents: [leaf] }, approval: () => "suspend" });
  handles.push(handle);
  const first = await handle.run({ sessionId, task: "Delegate twice inside one child." });
  expect(first.pendingApproval?.agent).toBe("leaf");
  const second = await handle.run({ sessionId, resume: { approvalId: first.pendingApproval!.approvalId, decisions: { repeat: true } } });
  expect(second.status).toBe("suspended");
  expect(second.pendingApproval?.requests).toEqual(first.pendingApproval!.requests);
  expect(second.pendingApproval!.approvalId).not.toBe(first.pendingApproval!.approvalId);
  const file = path.join(root, "repeat.txt");
  expect(await readFile(file, "utf8")).toBe("repeat.txt");
  await writeFile(file, "first write observed");
  const done = await handle.run({ sessionId, resume: { approvalId: second.pendingApproval!.approvalId, decisions: { repeat: false } } });
  expect(done.status).toBe("completed");
  expect(await readFile(file, "utf8")).toBe("first write observed");
});
