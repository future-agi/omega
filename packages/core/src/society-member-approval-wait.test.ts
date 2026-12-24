import { describe, expect, it, vi } from "vitest";
import { runSociety, type SocietyMemberEvent } from "./society-runtime.js";
import { createMockDecompositionProvider } from "./society-tree.js";
import { createSocietyMemberDeadline } from "./society-member-deadline.js";
import type { ToolDefinition } from "./types.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";
import type { ToolApprovalHandler } from "./runtime.js";

const candidates = [{ id: "ana", name: "Ana", capabilities: "research explore" }];
const lane = [
  {
    id: "inspect",
    objective: "Inspect evidence",
    role: "explore",
    dependsOn: [],
    successCriterion: "inspected",
  },
];
const termination = (perSubtaskMs: number, maxWallClockMs = 60_000) => ({
  maxRounds: 10,
  maxMessages: 100,
  maxWallClockMs,
  maxStallRounds: 3,
  perSubtaskMs,
});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function completions(events: SocietyMemberEvent[]) {
  return events.filter(
    (event): event is Extract<SocietyMemberEvent, { kind: "member.completed" }> =>
      event.kind === "member.completed",
  );
}

describe("society member timeout while the member waits on a person", () => {
  it("does not count a workerExecutor member's held wait toward perSubtaskMs", async () => {
    const events: SocietyMemberEvent[] = [];
    const result = await runSociety(
      "Inspect",
      candidates,
      {},
      {
        decompositionProvider: createMockDecompositionProvider(lane),
        maxPeerRounds: 0,
        termination: termination(300),
        onMemberEvent: (event) => events.push(event),
        workerExecutor: async (input) => {
          expect(typeof input.pauseTimeout).toBe("function");
          const release = input.pauseTimeout!();
          try {
            await sleep(900);
          } finally {
            release();
          }
          return "approved and done";
        },
      },
    );
    expect(completions(events).map((event) => event.summary)).not.toContainEqual(
      expect.stringContaining("timed out"),
    );
    expect(result.mergedArtifact).toContain("approved and done");
  });

  it("still times a member out on its remaining budget after the hold is released", async () => {
    const events: SocietyMemberEvent[] = [];
    const startedAt = Date.now();
    await runSociety(
      "Inspect",
      candidates,
      {},
      {
        decompositionProvider: createMockDecompositionProvider(lane),
        maxPeerRounds: 0,
        termination: termination(300),
        onMemberEvent: (event) => events.push(event),
        workerExecutor: async (input) => {
          const release = input.pauseTimeout!();
          await sleep(900);
          release();
          await new Promise<void>((_resolve, reject) =>
            input.signal?.addEventListener("abort", () => reject(input.signal?.reason), {
              once: true,
            }),
          );
          return "never";
        },
      },
    );
    const completed = completions(events);
    expect(completed.at(-1)?.ok).toBe(false);
    expect(completed.at(-1)?.summary).toContain("member execution timed out after 300ms");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_150);
  });

  it("pauses a model-backed member's budget while memberApproval.approveTool decides", async () => {
    let ran = 0;
    const tool: ToolDefinition = {
      name: "write_changelog",
      description: "Write the changelog.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false, risk: "medium" },
      async execute() {
        ran += 1;
        return { ok: true, content: "changelog written" };
      },
    };
    const model = functionModel({
      id: "approval-wait-member",
      respond: (req) =>
        req.tools.some((offered) => offered.name === "write_changelog") &&
        !req.messages.some((message) => message.role === "tool")
          ? { content: "", toolCalls: [{ id: "call-1", name: "write_changelog", arguments: {} }] }
          : "changelog done",
    });
    const slowYes = vi.fn<ToolApprovalHandler>(async () => {
      await sleep(900);
      return { approved: true };
    });
    const events: SocietyMemberEvent[] = [];
    await runSociety(
      "Inspect",
      candidates,
      {},
      {
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider(lane),
        decompositionAuthority: "fixed",
        maxPeerRounds: 0,
        termination: termination(300),
        workerProvider: model,
        memberTools: [tool],
        memberApproval: { approveTool: slowYes, approvalRiskThreshold: "medium" },
        onMemberEvent: (event) => events.push(event),
      },
    );
    expect(slowYes).toHaveBeenCalledTimes(1);
    expect(ran).toBe(1);
    expect(completions(events).map((event) => event.summary)).not.toContainEqual(
      expect.stringContaining("timed out"),
    );
  });

  it("moves the member's ask_member wait with the time it was held", async () => {
    const team = [
      ...candidates,
      { id: "cy", name: "Cy", capabilities: "test verify validate critic review" },
    ];
    const plan = [
      lane[0]!,
      {
        id: "bugs",
        objective: "List the bugs",
        role: "review",
        dependsOn: [],
        successCriterion: "a list",
      },
    ];
    const addressee = functionModel({
      id: "approval-wait-addressee",
      respond: async (req) => {
        if (/asks you a question/u.test(req.agent.instructions)) {
          await sleep(200);
          return "Version 2.4.0 ships next.";
        }
        return "ok";
      },
    });
    const replies: string[] = [];
    const errors: string[] = [];
    await runSociety(
      "Inspect",
      team,
      {},
      {
        roles: [
          { name: "researcher", description: "research planning", required: true },
          { name: "critic", description: "test verify validate", required: true },
        ],
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider(plan),
        decompositionAuthority: "fixed",
        maxPeerRounds: 0,
        termination: termination(600),
        workerProvider: addressee,
        askMember: true,
        workerExecutor: async ({ subtaskId, context, pauseTimeout }) => {
          if (subtaskId !== "inspect") return "bugs listed";
          const release = pauseTimeout!();
          try {
            await sleep(900);
          } finally {
            release();
          }
          try {
            replies.push(
              (
                await context.askMember!(
                  context.askMemberPeers![0]!.id,
                  "Which version ships?",
                  "notes",
                )
              ).reply,
            );
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
          return "inspected";
        },
      },
    );
    expect(errors).toEqual([]);
    expect(replies).toEqual(["Version 2.4.0 ships next."]);
  });
});

describe("createSocietyMemberDeadline", () => {
  it("keeps the wall clock a hard cap while held", async () => {
    const deadline = createSocietyMemberDeadline(1_000, 40);
    deadline.hold();
    await expect(deadline.wait(new Promise<void>(() => undefined))).resolves.toBe("wall");
  });

  it("counts overlapping holds until the last is released", async () => {
    const deadline = createSocietyMemberDeadline(40, 5_000);
    const first = deadline.hold();
    const second = deadline.hold();
    const startedAt = Date.now();
    const waited = deadline.wait(new Promise<void>(() => undefined));
    await sleep(60);
    first();
    first();
    await sleep(30);
    second();
    await expect(waited).resolves.toBe("budget");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(110);
  });

  it("returns undefined when the promise settles in time and rethrows its rejection", async () => {
    const deadline = createSocietyMemberDeadline(1_000, 1_000);
    await expect(deadline.wait(Promise.resolve())).resolves.toBeUndefined();
    await expect(deadline.wait(Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });
});
