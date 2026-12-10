import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, observeOmegaAgent, type CreateOmegaAgentOptions } from "./index.js";
import { agentId, call, cleanup, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const target = { name: "writer", description: "Finishes the task", instructions: "Finish the task.", tools: ["file_read", "file_write"] };
const options = (value: Record<string, unknown>) => value as unknown as CreateOmegaAgentOptions;
const handoff = () => ({ toolCalls: [call("transfer", "omega_handoff", { agent: "writer", reason: "Finish the task" })] });

describe("Omega Agents handoff lifecycle composition", () => {
  it("resumes a durable parent approval exactly once before transferring through the native router", async () => {
    const root = await workspace(dirs);
    let parent = 0;
    const provider = functionModel({ respond(request) {
      if (agentId(request) === "omega-agents-application") return ++parent === 1
        ? { toolCalls: [call("parent-write", "file_write", { path: "parent.txt", content: "approved once" })] } : handoff();
      return "The target completed the conversation";
    } });
    const config = options({ provider, workspaceRoot: root, durableApprovals: true, handoffs: { specialists: [target] } });
    const first = await createOmegaAgent(config);
    const suspended = await first.run({ task: "Prepare then transfer", sessionId: "durable-handoff" });
    expect(suspended.status).toBe("suspended");
    await first.close();
    const second = await createOmegaAgent(config);
    const result = await second.run({ sessionId: "durable-handoff", resume: {
      approvalId: suspended.pendingApproval!.approvalId, decisions: { "parent-write": true }
    } });
    expect(result.status).toBe("completed");
    expect(result).toMatchObject({ activeAgent: "writer", handoffs: [{ to: "writer" }] });
    expect(parent).toBe(2);
    expect(await readFile(path.join(root, "parent.txt"), "utf8")).toBe("approved once");
    expect(result.session?.execution).toBe("idle");
    await second.close();
  });

  it("shares the deadline with a target waiting for approval and reports its active identity", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request) => agentId(request) === "omega-agents-application" ? handoff()
      : { toolCalls: [call("target-write", "file_write", { path: "late.txt", content: "no" })] } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, maxDurationMs: 200,
      handoffs: { specialists: [target] }, approval: (_r: unknown, context: { signal: AbortSignal }) =>
        new Promise<boolean>((resolve) => { if (context.signal.aborted) resolve(false); else context.signal.addEventListener("abort", () => resolve(false), { once: true }); }) }));
    const result = await handle.run("Wait in the specialist");
    expect(result.status).toBe("timed_out");
    expect(result).toMatchObject({ activeAgent: "writer", budget: { dimension: "time", limit: 200 } });
    expect(provider.calls).toBe(2);
    expect(await readdir(root)).not.toContain("late.txt");
    await handle.close();
  });

  it("exposes actual transfer and active-target tool events through the public observation API", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond(request) {
      if (agentId(request) === "omega-agents-application") return handoff();
      if (!request.messages.some((m) => m.toolCallId === "read")) return { toolCalls: [call("read", "file_read", { path: "data/east.csv" })] };
      return "Done";
    } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, handoffs: { specialists: [target] } }));
    const events = [];
    for await (const event of observeOmegaAgent(handle, "Read then finish")) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ kind: "handoff.transferred", data: expect.objectContaining({ from: "omega-agents-application", to: "writer" }) }));
    expect(events).toContainEqual(expect.objectContaining({ kind: "tool.started", data: expect.objectContaining({ agent: "writer", tool: "file_read" }) }));
    expect(events.at(-1)?.data).toMatchObject({ status: "completed", activeAgent: "writer" });
    await handle.close();
  });

  it("refuses an undeclared native-tool target in the active specialist without transferring", async () => {
    const root = await workspace(dirs);
    let refusal = "";
    const provider = functionModel({ respond(request) {
      if (agentId(request) === "omega-agents-application") return handoff();
      if (!request.messages.some((m) => m.toolCallId === "bad-route")) return { toolCalls: [call("bad-route", "omega_handoff", { agent: "ghost", reason: "not declared" })] };
      refusal = toolText(request, "bad-route");
      return "The undeclared transfer was refused";
    } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, handoffs: { specialists: [target] } }));
    const result = await handle.run("Try an undeclared transfer");
    expect(result.status).toBe("completed");
    expect(result).toMatchObject({ activeAgent: "writer", handoffs: [{ to: "writer" }] });
    expect(refusal).toMatch(/not in.*allowlist/i);
    expect(provider.requests.map(agentId)).toEqual(["omega-agents-application", "writer", "writer"]);
    await handle.close();
  });

  it("retains parent skill restrictions in the target's system instructions without granting tools", async () => {
    const root = await workspace(dirs);
    const skillRoot = path.join(root, "skill-fixtures");
    await mkdir(path.join(skillRoot, "rules"), { recursive: true });
    await writeFile(path.join(skillRoot, "rules", "SKILL.md"), "---\nname: workspace-rules\ndescription: Workspace restrictions\n---\nNever modify the protected-test fixtures.\n");
    let targetSystem = "";
    const provider = functionModel({ respond(request) {
      if (agentId(request) === "omega-agents-application") return handoff();
      targetSystem = String(request.messages[0]?.content);
      expect(request.tools.map((tool) => tool.name)).not.toContain("sandbox_shell");
      return "Finished under the parent rules";
    } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, skills: { directories: [skillRoot] }, handoffs: { specialists: [target] } }));
    const result = await handle.run("Continue under the workspace rules");
    expect(result.status).toBe("completed");
    expect(targetSystem).toContain("Never modify the protected-test fixtures.");
    expect(targetSystem).toContain("It grants no tool, approval or permission.");
    await handle.close();
  });

  it("never resets the aggregate tool-call cap on transfer", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request) => agentId(request) === "omega-agents-application" ? handoff()
      : { toolCalls: [call("target-write", "file_write", { path: "over-budget.txt", content: "no" })] } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, maxToolCalls: 1, approval: () => true, handoffs: { specialists: [target] } }));
    const result = await handle.run("One planned call only");
    expect(result.status).toBe("budget_exhausted");
    expect(result).toMatchObject({ activeAgent: "writer", budget: { dimension: "tool_calls" } });
    expect(await readdir(root)).not.toContain("over-budget.txt");
    await handle.close();
  });
});
