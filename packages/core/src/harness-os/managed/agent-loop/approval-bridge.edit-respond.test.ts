import { describe, expect, it, vi } from "vitest";

import type { JsonObject, ToolApprovalRequest } from "../../../types.js";
import { createCommandPlanExecutor } from "../executor.js";
import type { ApprovalOutcome, ApprovalRequest, ManagedTaskExecutionContext } from "../types.js";
import * as approvalBridge from "./approval-bridge.js";
import { AgentLoopAwaitingApproval } from "./errors.js";

const request: ToolApprovalRequest = {
  id: "approval-fixture",
  callId: "call-fixture",
  toolName: "reviewed_action",
  arguments: { target: "original", originalOnly: true },
  reason: "review required"
};

function bridgeFor(outcome: ApprovalOutcome) {
  const requestApproval = vi.fn(async (): Promise<ApprovalOutcome> => outcome);
  const bridge = approvalBridge.createApprovalBridge({ requestApproval } as ManagedTaskExecutionContext);
  return { handler: bridge.handler, requestApproval };
}

describe("managed approval edit and respond bridge", () => {
  it("forwards approved replacement arguments exactly", async () => {
    const edited: JsonObject = { target: "reviewed", options: { enabled: false }, items: [1, null, "two"] };
    const { handler, requestApproval } = bridgeFor({ status: "approved", arguments: edited });

    const decision = await handler(request);

    expect(decision).toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "managed-agent",
      arguments: edited
    });
    expect(decision.arguments).toBe(edited);
    expect(requestApproval).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 0, {
      kind: "tool_call",
      toolName: request.toolName,
      arguments: request.arguments
    });
    expect(request.arguments).toStrictEqual({ target: "original", originalOnly: true });
  });

  it("forwards an empty approved replacement without merging original arguments", async () => {
    const edited: JsonObject = {};
    const { handler } = bridgeFor({ status: "approved", arguments: edited });

    const decision = await handler(request);

    expect(decision.arguments).toBe(edited);
    expect(decision.arguments).toStrictEqual({});
  });

  it("preserves approved decisions without arguments", async () => {
    const { handler } = bridgeFor({ status: "approved" });

    await expect(handler(request)).resolves.toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "managed-agent"
    });
  });

  it("maps responded to a non-approved response without denying or suspending", async () => {
    const response = "The reviewer supplied this answer instead of running the action.";
    const { handler } = bridgeFor({ status: "responded", response });

    await expect(handler(request)).resolves.toStrictEqual({ approved: false, response });
  });

  it("preserves the suspend sentinel and exact pending request", async () => {
    const pending: ApprovalRequest = {
      id: "pending-fixture",
      taskId: "task-fixture",
      agentId: "agent-fixture",
      stepIndex: 0,
      command: ["reviewed_action"],
      reason: "human review required",
      requestedAt: "2026-01-01T00:00:00.000Z",
      approvers: []
    };
    const { handler } = bridgeFor({ status: "suspend", request: pending });
    const result = handler(request);

    await expect(result).rejects.toBeInstanceOf(AgentLoopAwaitingApproval);
    await expect(result).rejects.toHaveProperty("request", pending);
    await result.catch((error: unknown) => {
      expect((error as AgentLoopAwaitingApproval).request).toBe(pending);
    });
  });

  it("never approves a tool call on an MCP input answer (lens #4425 P2-2)", async () => {
    const { handler } = bridgeFor({ status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });

    await expect(handler(request)).resolves.toMatchObject({ approved: false });
  });

  it("preserves denied decisions and their reason", async () => {
    const { handler } = bridgeFor({ status: "denied", reason: "reviewer declined" });

    await expect(handler(request)).resolves.toStrictEqual({ approved: false, reason: "reviewer declined" });
  });
});

const toolOnlyOutcomes: { label: string; outcome: ApprovalOutcome }[] = [
  { label: "responded", outcome: { status: "responded", response: "Use the reviewer answer." } },
  { label: "edited", outcome: { status: "approved", arguments: { command: "replacement" } } },
  // lens #4425 P2-2: an MCP input answer never authorizes a command-plan step.
  { label: "answered", outcome: { status: "answered", inputResponses: { city: { action: "decline" } } } }
];

describe("command-plan approval compatibility", () => {
  it.each(toolOnlyOutcomes)("does not execute command plans for $label tool-only outcomes", async ({ outcome }) => {
    // This in-memory fixture also completes on BASE, so the RED is the outcome assertion, not an absent port.
    const exec = vi.fn(async () => ({
      exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false, truncated: false
    }));
    const beginStep = vi.fn(async () => {});
    const commitStep = vi.fn(async () => {});
    const ctx = {
      task: {
        id: "command-task",
        input: { kind: "command-plan", steps: [{ command: "fixture-command", risky: true }] },
        cursor: 0,
        stepResults: []
      },
      spec: { sandboxPolicy: {} },
      workspace: { rootDir: "/fixture" },
      sandbox: { exec },
      memoryEnabled: false,
      requestApproval: async () => outcome,
      beginStep,
      commitStep
    } as unknown as ManagedTaskExecutionContext;

    const result = await createCommandPlanExecutor().executeTask(ctx);

    expect(result).toMatchObject({
      kind: "failed",
      result: {
        status: "failed",
        failureCode: "unsupported_approval_outcome",
        failureReason: "Command-plan approvals do not support tool edits or responses.",
        stepResults: []
      }
    });
    expect(exec).not.toHaveBeenCalled();
    expect(beginStep).not.toHaveBeenCalled();
    expect(commitStep).not.toHaveBeenCalled();
  });
});

// Restore the exact original descriptor even if the bridge or executor rejects.
async function withPrototypeArguments<T>(run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "arguments");
  try {
    Object.defineProperty(Object.prototype, "arguments", {
      configurable: true,
      writable: true,
      value: { target: "unreviewed" }
    });
    return await run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "arguments");
    else Object.defineProperty(Object.prototype, "arguments", previous);
  }
}

describe("managed approval payload provenance", () => {
  it("ignores Object.prototype.arguments in legacy bridge approvals", async () => {
    const { handler } = bridgeFor({ status: "approved" });

    const decision = await withPrototypeArguments(() => handler(request));

    expect(Object.hasOwn(decision, "arguments")).toBe(false);
    expect(decision).toStrictEqual({
      approved: true,
      reason: "approved (governed)",
      reviewerId: "managed-agent"
    });
  });

  it("allows legacy command approvals when Object.prototype.arguments is set", async () => {
    const exec = vi.fn(async () => ({
      exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false, truncated: false
    }));
    const beginStep = vi.fn(async () => {});
    const commitStep = vi.fn(async () => {});
    const ctx = {
      task: {
        id: "command-task",
        input: { kind: "command-plan", steps: [{ command: "fixture-command", risky: true }] },
        cursor: 0,
        stepResults: []
      },
      spec: { sandboxPolicy: {} },
      workspace: { rootDir: "/fixture" },
      sandbox: { exec },
      memoryEnabled: false,
      requestApproval: async () => ({ status: "approved" }),
      beginStep,
      commitStep
    } as unknown as ManagedTaskExecutionContext;

    const result = await withPrototypeArguments(() => createCommandPlanExecutor().executeTask(ctx));

    expect(result).toMatchObject({
      kind: "completed",
      result: { status: "completed", stepResults: [{ command: ["fixture-command"], status: "passed" }] }
    });
    expect(exec).toHaveBeenCalledOnce();
    expect(beginStep).toHaveBeenCalledOnce();
    expect(commitStep).toHaveBeenCalledOnce();
  });

  it("reads approved replacement arguments only once", async () => {
    const edited: JsonObject = { target: "reviewed" };
    let reads = 0;
    const { handler } = bridgeFor({
      status: "approved",
      get arguments() {
        reads += 1;
        return reads === 1 ? edited : { target: "unreviewed" };
      }
    });

    const decision = await handler(request);

    expect(reads).toBe(1);
    expect(decision.arguments).toBe(edited);
  });

  it("uses descriptor-backed arguments instead of proxy get-trap values", async () => {
    const edited: JsonObject = { target: "reviewed" };
    let trappedReads = 0;
    const outcome = new Proxy({ status: "approved" as const, arguments: edited }, {
      get(target, key, receiver) {
        if (key === "arguments") {
          trappedReads += 1;
          return { target: "unreviewed" };
        }
        return Reflect.get(target, key, receiver);
      }
    });
    const { handler } = bridgeFor(outcome);

    const decision = await handler(request);

    expect(decision.arguments).toBe(edited);
    expect(trappedReads).toBe(0);
  });
});
