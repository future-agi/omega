import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ToolAnnotations, ToolApprovalRequest } from "./types.js";

const agent: AgentSpec = {
  id: "approval-empty-reason",
  name: "Approval empty reason",
  model: "scripted",
  instructions: "Run the requested action.",
  tools: ["action"],
  sandbox: { mode: "none" }
};

const blankReasons = ["", " \t\n "];

function fixture(
  annotations: ToolAnnotations | undefined,
  options: Pick<OmegaRuntimeOptions, "approveTool" | "approvalRequired"> = {}
) {
  let turns = 0;
  const execute = vi.fn(() => ({ executed: true }));
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate() {
        return ++turns === 1
          ? { content: "", toolCalls: [{ id: "call-1", name: "action", arguments: {} }] }
          : { content: "Done." };
      }
    }),
    tools: new ToolRegistry().register({
      name: "action",
      description: "Perform the requested action.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      ...(annotations !== undefined ? { annotations } : {}),
      execute
    }),
    maxTurns: 3,
    approvalRiskThreshold: "high",
    ...options
  });
  return { execute, run: () => runtime.run(agent, { input: "Run the action." }) };
}

function approvalSpy() {
  return vi.fn((_request: ToolApprovalRequest) => ({ approved: true }));
}

function expectApproval(approveTool: ReturnType<typeof approvalSpy>, reason: string) {
  expect(approveTool).toHaveBeenCalledTimes(1);
  expect(approveTool.mock.calls[0]![0]).toMatchObject({
    toolName: "action",
    callId: "call-1",
    reason
  });
  expect(approveTool.mock.calls[0]![0].reason.trim().length).toBeGreaterThan(0);
}

describe("runtime tool approval with blank reasons", () => {
  it("01 always asks exactly once for an empty or whitespace-only policy reason", async () => {
    for (const reason of blankReasons) {
      const approveTool = approvalSpy();
      const approvalRequired = vi.fn(() => "Host reason must not replace the policy.");
      const f = fixture({ approval: { mode: "always", reason } }, { approveTool, approvalRequired });
      await f.run();
      expectApproval(approveTool, "Tool policy requires approval for every call.");
      expect(approvalRequired).not.toHaveBeenCalled();
      expect(f.execute).toHaveBeenCalledTimes(1);
    }
  });

  it("02 on-risk asks at the threshold for an empty or whitespace-only policy reason", async () => {
    for (const reason of blankReasons) {
      const approveTool = approvalSpy();
      const f = fixture({ risk: "high", approval: { mode: "on-risk", reason } }, { approveTool });
      await f.run();
      expectApproval(approveTool, "Tool risk is high; approval threshold is high.");
      expect(f.execute).toHaveBeenCalledTimes(1);
    }
  });

  it("03 a blank host reason still asks when there is no annotation policy", async () => {
    for (const reason of blankReasons) {
      const approveTool = approvalSpy();
      const approvalRequired = vi.fn(() => reason);
      const f = fixture(undefined, { approveTool, approvalRequired });
      await f.run();
      expect(approvalRequired).toHaveBeenCalledTimes(1);
      expectApproval(approveTool, "Tool approval is required.");
      expect(f.execute).toHaveBeenCalledTimes(1);
    }
  });

  it("04 a blank always reason without an approval handler refuses execution", async () => {
    for (const reason of blankReasons) {
      const f = fixture({ approval: { mode: "always", reason } });
      const result = await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(result.toolResults).toHaveLength(1);
      expect(result.toolResults[0]).toMatchObject({
        ok: false,
        content: {
          approval: "rejected",
          reason: "Tool approval is required, but no approval handler is configured."
        }
      });
    }
  });

  it("05 preserves a non-empty approval reason verbatim", async () => {
    for (const reason of ["needs sign-off", "  needs sign-off \n"]) {
      const approveTool = approvalSpy();
      const f = fixture({ approval: { mode: "always", reason } }, { approveTool });
      await f.run();
      expectApproval(approveTool, reason);
      expect(f.execute).toHaveBeenCalledTimes(1);
    }
  });

  it("06 mode never runs the tool without approval even with high risk and a blank reason", async () => {
    const approveTool = approvalSpy();
    const f = fixture({ risk: "high", approval: { mode: "never", reason: "" } }, { approveTool });
    const result = await f.run();
    expect(approveTool).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { executed: true } });
  });

  it("08 a non-string host reason refuses the call with a plain reason instead of throwing", async () => {
    for (const [value, kind] of [[null, "null"], [false, "boolean"], [0, "number"]] as const) {
      const approveTool = approvalSpy();
      const approvalRequired = vi.fn(() => value as unknown as string);
      const f = fixture(undefined, { approveTool, approvalRequired });
      const result = await f.run();
      expect(approvalRequired).toHaveBeenCalledTimes(1);
      expect(approveTool).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(result.toolResults).toHaveLength(1);
      expect(result.toolResults[0]).toMatchObject({
        ok: false,
        content: {
          approval: "rejected",
          reason: `approvalRequired returned ${kind}; return a string reason or undefined.`
        }
      });
    }
  });

  it("07 on-risk below the threshold runs without approval", async () => {
    const approveTool = approvalSpy();
    const f = fixture({ risk: "medium", approval: { mode: "on-risk", reason: "" } }, { approveTool });
    const result = await f.run();
    expect(approveTool).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { executed: true } });
  });
});
