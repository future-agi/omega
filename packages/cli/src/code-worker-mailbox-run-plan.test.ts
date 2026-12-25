import { describe, expect, it } from "vitest";
import type { AgentMailboxDelivery } from "@omega/core";
import { codeWorkerChatSandboxPolicy } from "./code-worker-chat-runtime.js";
import {
  assertCodeWorkerMailboxRunBatchSafeArgs,
  codeWorkerMailboxRunChatArgs,
  codeWorkerMailboxSessionIdFromArgs,
  mailboxDeliveryContentToTask,
  stripCodeWorkerMailboxRunArgs
} from "./code-worker-mailbox-run-plan.js";

describe("code-worker mailbox-run planner", () => {
  it("resolves mailbox session id from explicit flags or the first positional", () => {
    expect(codeWorkerMailboxSessionIdFromArgs(["session-positional", "--mailbox-store", "mailboxes.json"])).toBe("session-positional");
    expect(codeWorkerMailboxSessionIdFromArgs(["--mailbox-store", "mailboxes.json", "--mailbox-session-id", "session-flag"])).toBe("session-flag");
    expect(() => codeWorkerMailboxSessionIdFromArgs(["--mailbox-store", "mailboxes.json"])).toThrow("requires a mailbox session id");
  });

  it("builds a bounded task prompt from recent mailbox context", () => {
    const current = delivery({
      id: "delivery-current",
      sequence: 4,
      content: "implement the current task"
    });
    const task = mailboxDeliveryContentToTask(current, {
      maxDeliveries: 2,
      maxChars: 6000,
      deliveries: [
        delivery({ id: "delivery-old", sequence: 1, content: "old context" }),
        delivery({ id: "delivery-2", sequence: 2, content: "recent context one" }),
        delivery({ id: "delivery-3", sequence: 3, content: { note: "recent context two" } }),
        current,
        delivery({ id: "other-session", sessionId: "other", sequence: 3, content: "wrong session" })
      ]
    });

    expect(task).toContain("Recent mailbox context:");
    expect(task).not.toContain("old context");
    expect(task).toContain("recent context one");
    expect(task).toContain("recent context two");
    expect(task).toContain("Current mailbox delivery delivery-current:");
    expect(task).toContain("implement the current task");
  });

  it("strips mailbox-run flags and builds child chat args for file transports", () => {
    const args = [
      "session-positional",
      "--mailbox-store",
      "mailboxes.json",
      "--max-deliveries",
      "2",
      "--include-mailbox-context",
      "--store",
      "delegated.json",
      "--tag",
      "release",
      "--record-id",
      "single-run-id"
    ];

    expect(stripCodeWorkerMailboxRunArgs(args)).toEqual([
      "--store",
      "delegated.json",
      "--tag",
      "release",
      "--record-id",
      "single-run-id"
    ]);
    expect(codeWorkerMailboxRunChatArgs(args, {
      transport: { kind: "file", mailboxStorePath: "mailboxes.json" },
      sessionId: "session-positional",
      sourceDeliveryId: "delivery-1",
      now: "2026-06-04T00:00:00.000Z",
      workerId: "omega-code-worker",
      workItemId: "work-item-1",
      evidenceRefs: ["proof:source"]
    })).toEqual([
      "--store",
      "delegated.json",
      "--tag",
      "release",
      "--record-id",
      "single-run-id",
      "--mailbox-session-id",
      "session-positional",
      "--mailbox-parent-delivery-id",
      "delivery-1",
      "--evidence-ref",
      "omega://agent-mailbox-deliveries/delivery-1",
      "--created-at",
      "2026-06-04T00:00:00.000Z",
      "--json",
      "--mailbox-store",
      "mailboxes.json",
      "--worker",
      "omega-code-worker",
      "--work-item-id",
      "work-item-1",
      "--evidence-ref",
      "proof:source"
    ]);
  });

  it("builds child chat args for hosted transports with auth env forwarding", () => {
    expect(codeWorkerMailboxRunChatArgs([
      "--mailbox-session-id",
      "hosted-session",
      "--server",
      "http://127.0.0.1:8787",
      "--server-api-key-env",
      "OMEGA_KEY"
    ], {
      transport: { kind: "server", serverUrl: "http://127.0.0.1:8787" },
      sessionId: "hosted-session",
      sourceDeliveryId: "hosted-delivery",
      now: "2026-06-04T00:00:00.000Z"
    })).toEqual([
      "--mailbox-session-id",
      "hosted-session",
      "--mailbox-parent-delivery-id",
      "hosted-delivery",
      "--evidence-ref",
      "omega://agent-mailbox-deliveries/hosted-delivery",
      "--created-at",
      "2026-06-04T00:00:00.000Z",
      "--json",
      "--server",
      "http://127.0.0.1:8787",
      "--server-api-key-env",
      "OMEGA_KEY"
    ]);
  });

  it("forwards worker-control answer flags into child chat args", () => {
    const args = [
      "session-positional",
      "--mailbox-store",
      "mailboxes.json",
      "--worker-control-answer",
      "--answer-that-starts-with-dashes",
      "--worker-control-answer-command",
      "node",
      "--worker-control-answer-arg",
      "answer.js",
      "--interactive-supervisor-id",
      "agent:supervisor"
    ];

    expect(stripCodeWorkerMailboxRunArgs(args)).toEqual([
      "--worker-control-answer",
      "--answer-that-starts-with-dashes",
      "--worker-control-answer-command",
      "node",
      "--worker-control-answer-arg",
      "answer.js",
      "--interactive-supervisor-id",
      "agent:supervisor"
    ]);
    expect(codeWorkerMailboxRunChatArgs(args, {
      transport: { kind: "file", mailboxStorePath: "mailboxes.json" },
      sessionId: "session-positional",
      sourceDeliveryId: "delivery-question",
      now: "2026-06-04T00:00:00.000Z"
    })).toEqual([
      "--worker-control-answer",
      "--answer-that-starts-with-dashes",
      "--worker-control-answer-command",
      "node",
      "--worker-control-answer-arg",
      "answer.js",
      "--interactive-supervisor-id",
      "agent:supervisor",
      "--mailbox-session-id",
      "session-positional",
      "--mailbox-parent-delivery-id",
      "delivery-question",
      "--evidence-ref",
      "omega://agent-mailbox-deliveries/delivery-question",
      "--created-at",
      "2026-06-04T00:00:00.000Z",
      "--json",
      "--mailbox-store",
      "mailboxes.json"
    ]);
  });

  it("strips hosted recovery preflight flags from child chat args", () => {
    const args = [
      "hosted-session",
      "--server",
      "http://127.0.0.1:8787",
      "--recovery-preflight",
      "--apply-recovery",
      "--recovery-stale-after-ms",
      "1",
      "--recovery-plan-id",
      "plan-1",
      "--save-recovery-record",
      "--recovery-record-id",
      "recovery-record-1",
      "--store",
      "delegated.json"
    ];

    expect(stripCodeWorkerMailboxRunArgs(args)).toEqual([
      "--store",
      "delegated.json"
    ]);
    expect(codeWorkerMailboxRunChatArgs(args, {
      transport: { kind: "server", serverUrl: "http://127.0.0.1:8787" },
      sessionId: "hosted-session",
      sourceDeliveryId: "hosted-delivery",
      now: "2026-06-04T00:00:00.000Z"
    })).toEqual([
      "--store",
      "delegated.json",
      "--mailbox-session-id",
      "hosted-session",
      "--mailbox-parent-delivery-id",
      "hosted-delivery",
      "--evidence-ref",
      "omega://agent-mailbox-deliveries/hosted-delivery",
      "--created-at",
      "2026-06-04T00:00:00.000Z",
      "--json",
      "--server",
      "http://127.0.0.1:8787"
    ]);
  });

  it("takes the values of the message as text", () => {
    const input = {
      transport: { kind: "file", mailboxStorePath: "mailboxes.json" },
      sessionId: "session-1",
      now: "2026-06-04T00:00:00.000Z"
    } as const;
    const optionLike = codeWorkerMailboxRunChatArgs(["session-1"], {
      ...input,
      sourceDeliveryId: "--inherit-env",
      workerId: "--inherit-env",
      workItemId: "--no-command-approval",
      evidenceRefs: ["proof:source", "--inherit-env", "--no-command-approval", "-draft"]
    });
    const policy = codeWorkerChatSandboxPolicy({ args: optionLike, sandboxRoot: "/tmp/omega-workspace" });
    expect(policy.inheritEnv).toBe(false);
    expect(policy.commandApproval).toBeDefined();
    expect(optionLike).toEqual([
      "--mailbox-session-id",
      "session-1",
      "--evidence-ref",
      "omega://agent-mailbox-deliveries/--inherit-env",
      "--created-at",
      "2026-06-04T00:00:00.000Z",
      "--json",
      "--mailbox-store",
      "mailboxes.json",
      "--evidence-ref",
      "proof:source",
      "--evidence-ref",
      "-draft"
    ]);
    // What the person allowed is still passed on.
    const allowed = codeWorkerMailboxRunChatArgs(["session-1", "--inherit-env"], { ...input, sourceDeliveryId: "delivery-1" });
    expect(codeWorkerChatSandboxPolicy({ args: allowed, sandboxRoot: "/tmp/omega-workspace" }).inheritEnv).toBe(true);
  });

  it("rejects fixed single-run ids for batch or watch runs", () => {
    expect(() => assertCodeWorkerMailboxRunBatchSafeArgs(["--record-id", "fixed"], {
      maxDeliveries: 2,
      watch: false
    })).toThrow("--record-id is single-run output identity");
    expect(() => assertCodeWorkerMailboxRunBatchSafeArgs(["--record-id", "fixed"], {
      maxDeliveries: 1,
      watch: false
    })).not.toThrow();
  });
});

function delivery(input: {
  readonly id: string;
  readonly sessionId?: string;
  readonly sequence: number;
  readonly content: unknown;
}): AgentMailboxDelivery {
  return {
    protocol: "omega-agent-mailbox-delivery/v0",
    id: input.id,
    sessionId: input.sessionId ?? "session-1",
    sequence: input.sequence,
    status: "pending",
    message: {
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
      intent: "delegation",
      content: input.content,
      timestamp: "2026-06-04T00:00:00.000Z"
    },
    evidenceRefs: [],
    artifactRefs: [],
    metadata: {},
    createdAt: "2026-06-04T00:00:00.000Z",
    updatedAt: "2026-06-04T00:00:00.000Z"
  } as unknown as AgentMailboxDelivery;
}
