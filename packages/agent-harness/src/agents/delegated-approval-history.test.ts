import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { agentId, call, cleanup, workspace } from "./phase3.fixture.js";
import type { OmegaAgentHandle } from "./types.js";

const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map(h => h.close())); await cleanup(dirs); });

function provider(task: string) {
  return functionModel({ id: "resume-history", respond(request) {
    if (request.messages.some(message => message.role === "tool")) return "done";
    return { toolCalls: [agentId(request) === "writer"
      ? call("write", "file_write", { path: "effect.txt", content: "written" })
      : call("delegate", "omega_delegate", { agent: "writer", task })] };
  } });
}
const writer = { name: "writer", description: "Writes files", instructions: "Do the task", tools: ["file_write"] };

it("#2801 resumes a session specialist without loading external history and still saves the completed exchange", async () => {
  const root = await workspace(dirs);
  const load = vi.fn(async (): Promise<undefined> => { throw new Error("history unavailable"); }).mockResolvedValueOnce(undefined);
  const save = vi.fn(async () => {});
  const handle = await createOmegaAgent({ workspaceRoot: root, provider: provider("write"), durableApprovals: true,
    delegatedApprovals: "suspend", toolConcurrency: 1, approval: () => "suspend",
    delegation: { subagents: [{ ...writer, persistence: "session" }], maxConcurrent: 1, history: { load, save } } });
  handles.push(handle);
  const suspended = await handle.run({ sessionId: "s", task: "delegate" });
  expect(suspended.status).toBe("suspended");
  expect(save).not.toHaveBeenCalled();
  // The one allowed external load happened before suspension (review #3492): resume adds none.
  expect(load).toHaveBeenCalledTimes(1);
  const result = await handle.run({ sessionId: "s", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } });
  expect(load).toHaveBeenCalledTimes(1);
  expect(result.status).toBe("completed");
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ parentSessionId: "s", specialist: "writer" }, expect.arrayContaining([
    expect.objectContaining({ role: "user", content: "write" }), expect.objectContaining({ role: "assistant", content: "done" })]), expect.any(AbortSignal));
  expect(await readFile(path.join(root, "effect.txt"), "utf8")).toBe("written");
});

it("#2801 admits a schema-valid 8000-code-point delegation task through checkpoint and restore", async () => {
  const root = await workspace(dirs);
  const handle = await createOmegaAgent({ workspaceRoot: root, provider: provider("🌿".repeat(8000)), durableApprovals: true,
    delegatedApprovals: "suspend", toolConcurrency: 1, approval: () => "suspend", delegation: { subagents: [writer] } });
  handles.push(handle);
  const suspended = await handle.run({ sessionId: "s", task: "delegate" });
  expect(suspended.status).toBe("suspended");
  const result = await handle.run({ sessionId: "s", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } });
  expect(result.status).toBe("completed");
  expect(await readFile(path.join(root, "effect.txt"), "utf8")).toBe("written");
});
