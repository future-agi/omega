import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { agentId, call, cleanup, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const hasResult = (request: ModelRequest, id: string) => request.messages.some((m) => m.role === "tool" && m.toolCallId === id);
const delegate = (id: string) => call(id, "omega_delegate", { agent: "writer", task: id });
const write = (id: string) => call(id, "file_write", { path: `${id}.txt`, content: id });
const options = { durableApprovals: true, delegatedApprovals: "suspend" as const, toolConcurrency: 1, maxModelCalls: 16,
  delegation: { maxDelegations: 2, subagents: [{ name: "writer", description: "Writer", instructions: "Write files.", tools: ["file_write"] }] } };

it("#2801/#2802 counts delegation starts across suspension without charging the resumed child twice", async () => {
  const childTasks: unknown[] = [];
  const provider = functionModel({ respond(request) {
    if (agentId(request) === "writer") {
      const task = request.messages.find((m) => m.role === "user")?.content;
      childTasks.push(task);
      if (task === "second" && !hasResult(request, "pending")) return { toolCalls: [write("pending")] };
      return `finished ${task}`;
    }
    for (const id of ["first", "second", "third"]) if (!hasResult(request, id)) return { toolCalls: [delegate(id)] };
    return toolText(request, "third");
  } });
  const handle = await createOmegaAgent({ ...options, provider, workspaceRoot: await workspace(dirs), approval: () => "suspend" });
  try {
    const paused = await handle.run({ task: "Delegate three tasks", sessionId: "cap" });
    expect(paused.status).toBe("suspended");
    expect(childTasks).toEqual(["first", "second"]);
    const result = await handle.run({ sessionId: "cap", resume: { approvalId: paused.pendingApproval!.approvalId, decisions: { pending: false } } });
    expect(result.status).toBe("completed");
    expect(childTasks).toEqual(["first", "second", "second"]);
    expect(result.output).toContain("Delegation limit (2)");
  } finally { await handle.close(); }
});

it("#2801 retains the child's observed tools and model/tool usage after a resumed denial", async () => {
  const root = await workspace(dirs);
  let parentResult = "";
  const provider = functionModel({ respond(request) {
    if (agentId(request) !== "writer") {
      if (!hasResult(request, "delegate")) return { toolCalls: [delegate("delegate")] };
      parentResult = toolText(request, "delegate");
      return "Finished.";
    }
    if (!hasResult(request, "before")) return { toolCalls: [write("before")] };
    if (!hasResult(request, "pending")) return { toolCalls: [write("pending")] };
    return "Finished writer.";
  } });
  const handle = await createOmegaAgent({ ...options, provider, workspaceRoot: root, approval: (r) => r.callId === "before" ? true : "suspend" });
  try {
    const paused = await handle.run({ task: "Delegate to writer", sessionId: "usage" });
    expect(paused.status).toBe("suspended");
    expect(await readFile(path.join(root, "before.txt"), "utf8")).toBe("before");
    const result = await handle.run({ sessionId: "usage", resume: { approvalId: paused.pendingApproval!.approvalId, decisions: { pending: false } } });
    expect(result.status).toBe("completed");
    expect(result.delegations).toEqual([expect.objectContaining({ status: "completed", toolsUsed: ["file_write"],
      usage: expect.objectContaining({ modelCalls: 3, toolCalls: 2 }) })]);
    expect(JSON.parse(parentResult)).toMatchObject({ toolsUsed: ["file_write"] });
  } finally { await handle.close(); }
});
