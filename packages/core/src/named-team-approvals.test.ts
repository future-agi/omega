import { describe, expect, it, vi } from "vitest";
import { runAgent } from "./framework.js";
import { createMockDecompositionProvider } from "./society-runtime.js";
import type { ModelProvider, ToolDefinition, TraceEvent } from "./types.js";
import type { NamedTeamMemberInput, NamedTeamRunOptions, NamedTeamRunResult, NamedTeamSnapshot } from "./named-team.js";

const TASK = "Research the question, then write the answer";
const PLAN = [
  { id: "subtask-1", objective: "Research the question", role: "explore", dependsOn: [] as string[], successCriterion: "research supplied" },
  { id: "subtask-2", objective: "Write the answer", role: "implement", dependsOn: [] as string[], successCriterion: "answer supplied" },
];
const ROLES = [
  { name: "researcher", description: "research explore evidence", required: true },
  { name: "implementer", description: "implement write build", required: true },
  { name: "critic", description: "review critique integrate", required: true },
];
const REFUSED = "A tool call that needed approval was refused.";

function fixture() {
  const team: NamedTeamSnapshot = {
    id: "team-17", name: "Answer team", revision: "revision-4",
    members: [
      { id: "researcher-1", name: "Researcher", capabilities: "research explore evidence" },
      { id: "implementer-1", name: "Implementer", capabilities: "implement write build" },
      { id: "critic-1", name: "Critic", capabilities: "review critique integrate" },
    ],
  };
  const loadTeam = vi.fn(async (_teamId: string, _input: { signal?: AbortSignal }): Promise<NamedTeamSnapshot | undefined> => team);
  const provider = createMockDecompositionProvider(PLAN);
  const executeMember = vi.fn(async (_memberId: string, input: NamedTeamMemberInput): Promise<string> =>
    input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`);
  const options: NamedTeamRunOptions = {
    loadTeam, executeMember, integrator: "critic-1",
    planner: { decompositionProvider: provider, roles: ROLES },
    limits: { maxWallClockMs: 10_000, perSubtaskMs: 5_000 },
  };
  return { team, executeMember, options };
}

/** A high-risk tool and a member model that calls it once per entry of `calls`, one call per turn. */
function riskyTool(calls: readonly { readonly id: string; readonly recordId: string }[] = [{ id: "c1", recordId: "rec-secret-42" }]) {
  const ran: string[] = [];
  const tool: ToolDefinition = {
    name: "delete_records",
    description: "Delete records.",
    inputSchema: { type: "object", properties: { recordId: { type: "string" } } },
    annotations: { readOnly: false, risk: "high" },
    async execute(args) { ran.push(String((args as { recordId?: unknown }).recordId)); return { ok: true, content: "deleted" }; },
  };
  let turn = 0;
  const provider: ModelProvider = {
    id: "member-model",
    supports: ["text"],
    async generate() {
      turn += 1;
      const call = calls[turn - 1];
      return call === undefined
        ? { content: "finished" }
        : { content: "Deleting.", toolCalls: [{ id: call.id, name: "delete_records", arguments: { recordId: call.recordId } }] };
    },
  };
  return { tool, provider, ran };
}

/** Makes `memberId` run a real agent with the risky tool on the given kind of call; others return plain text. */
function withRiskyMember(
  f: ReturnType<typeof fixture>,
  risky: ReturnType<typeof riskyTool>,
  where: { readonly memberId: string; readonly kind: "subtask" | "integration" },
) {
  f.executeMember.mockImplementation(async (memberId, input) => {
    if (memberId === where.memberId && input.kind === where.kind) {
      const out = await runAgent({ name: "member", instructions: "Act.", model: risky.provider.id, tools: [risky.tool] }, input.objective, {
        providers: [risky.provider],
        approveTool: input.approveTool,
        run: { signal: input.signal },
      });
      return `${out.content} (tool ok: ${out.toolResults[0]?.ok})`;
    }
    return input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`;
  });
}

const modulePath = "./named-team.js";
const api = (): Promise<typeof import("./named-team.js")> => import(/* @vite-ignore */ modulePath);

async function resume(approvalId: string | undefined, decision: unknown): Promise<NamedTeamRunResult> {
  const { resumeNamedTeam } = await api();
  expect(typeof resumeNamedTeam).toBe("function");
  return resumeNamedTeam(approvalId as string, decision as Parameters<typeof resumeNamedTeam>[1]);
}

const row = (result: NamedTeamRunResult, memberId: string, subtaskId: string, attempt = 1) =>
  result.memberResults[JSON.stringify([memberId, subtaskId, attempt])];

describe("runNamedTeam member tool approvals", () => {
  it("a member tool call that needs approval returns the team run as waiting, not failed", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const result = await runNamedTeam(f.team.id, TASK, f.options);
    expect(result.status).toBe("waiting");
    expect(result.pendingApproval).toBeDefined();
    expect(result.output).toBe("");
    expect(result.planSubstituted).toBe(false);
    expect(result.trace.events).toEqual([]);
    expect(risky.ran).toEqual([]);
    await resume(result.pendingApproval?.approvalId, { approved: false });
  });

  it("the pending approval names team, run, member, subtask, attempt, tool and risk, and the envelope holds no argument values", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    withRiskyMember(f, riskyTool(), { memberId: "researcher-1", kind: "subtask" });
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, runId: "host-run-9" });
    expect(result.status).toBe("waiting");
    expect(result.pendingApproval).toMatchObject({
      teamId: "team-17", runId: "host-run-9", memberId: "researcher-1", subtaskId: "subtask-1", attempt: 1, toolName: "delete_records", risk: "high",
    });
    expect(typeof result.pendingApproval?.approvalId).toBe("string");
    expect(Object.keys(result.pendingApproval ?? {}).sort()).toEqual(
      ["approvalId", "attempt", "memberId", "risk", "runId", "subtaskId", "teamId", "toolName"]);
    expect(JSON.stringify(result)).not.toContain("rec-secret-42");
    await resume(result.pendingApproval?.approvalId, { approved: false });
  });

  it("resumeNamedTeam with an approval runs that member's tool and the team returns one integrated answer", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: true });
    expect(done.status).toBe("completed");
    expect(done.output).toBe("One integrated answer");
    expect(done.pendingApproval).toBeUndefined();
    expect(risky.ran).toEqual(["rec-secret-42"]);
    expect(row(done, "researcher-1", "subtask-1")?.output).toContain("tool ok: true");
  });

  it("a refusal fails only that member's subtask; its sibling keeps its result and the run is partial", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: false, reason: "not allowed" });
    expect(done.status).toBe("partial");
    expect(row(done, "researcher-1", "subtask-1")).toMatchObject({ status: "failed", error: REFUSED });
    expect(row(done, "implementer-1", "subtask-2")).toMatchObject({ status: "completed", output: "artifact-subtask-2" });
    expect(risky.ran).toEqual([]);
    expect(f.executeMember.mock.calls.some(([, input]) => input.kind === "integration")).toBe(true);
  });

  it("after a refusal, later approval requests from the same attempt are refused without surfacing", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool([{ id: "c1", recordId: "rec-1" }, { id: "c2", recordId: "rec-2" }]);
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: false });
    expect(done.status).not.toBe("waiting");
    expect(done.pendingApproval).toBeUndefined();
    expect(done.status).toBe("partial");
    expect(risky.ran).toEqual([]);
    expect(row(done, "researcher-1", "subtask-1")).toMatchObject({ status: "failed", error: REFUSED });
  });

  it("a member needing two approvals in one attempt surfaces them one at a time", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool([{ id: "c1", recordId: "rec-1" }, { id: "c2", recordId: "rec-2" }]);
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const first = await runNamedTeam(f.team.id, TASK, f.options);
    expect(first.status).toBe("waiting");
    const second = await resume(first.pendingApproval?.approvalId, { approved: true });
    expect(second.status).toBe("waiting");
    expect(second.pendingApproval).toMatchObject({ memberId: "researcher-1", subtaskId: "subtask-1", attempt: 1 });
    expect(second.pendingApproval?.approvalId).not.toBe(first.pendingApproval?.approvalId);
    expect(risky.ran).toEqual(["rec-1"]);
    const done = await resume(second.pendingApproval?.approvalId, { approved: true });
    expect(done.status).toBe("completed");
    expect(risky.ran).toEqual(["rec-1", "rec-2"]);
  });

  it("the integrating member's tool call can wait for approval under subtask $integration", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "critic-1", kind: "integration" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    expect(waiting.pendingApproval).toMatchObject({ memberId: "critic-1", subtaskId: "$integration", attempt: 1, toolName: "delete_records" });
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: true });
    expect(done.status).toBe("completed");
    expect(row(done, "critic-1", "$integration")?.output).toContain("tool ok: true");
    expect(risky.ran).toEqual(["rec-secret-42"]);
  });

  it("resumeNamedTeam rejects an unknown or used approval id, and a decision without a boolean approved, with TypeError", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    const id = waiting.pendingApproval?.approvalId;
    const unknown = { name: "TypeError", message: "No pending team approval has this id." };
    await expect(resume("team_approval_unknown", { approved: true })).rejects.toMatchObject(unknown);
    await expect(resume(undefined, { approved: true })).rejects.toMatchObject(unknown);
    const badDecision = { name: "TypeError", message: "A decision needs an own boolean approved field." };
    for (const decision of [{}, null, [], "yes", { approved: "yes" }, Object.create({ approved: true })]) {
      await expect(resume(id, decision)).rejects.toMatchObject(badDecision);
    }
    const done = await resume(id, { approved: true });
    expect(done.status).toBe("completed");
    expect(risky.ran).toEqual(["rec-secret-42"]);
    await expect(resume(id, { approved: true })).rejects.toMatchObject(unknown);
  });

  it("aborting a waiting run drops its approval; resuming it returns the settled envelope without running the tool", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "implementer-1", kind: "subtask" });
    const controller = new AbortController();
    const waiting = await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal });
    expect(waiting.status).toBe("waiting");
    expect(waiting.pendingApproval).toMatchObject({ memberId: "implementer-1", subtaskId: "subtask-2" });
    controller.abort(new Error("cancel named team"));
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: true });
    expect(done.status).toBe("partial");
    expect(done.pendingApproval).toBeUndefined();
    expect(row(done, "researcher-1", "subtask-1")).toMatchObject({ status: "completed", output: "artifact-subtask-1" });
    expect(risky.ran).toEqual([]);
  }, 15_000);

  it("every member call receives approveTool; a member whose tools need no approval runs as before with no pendingApproval", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const result = await runNamedTeam(f.team.id, TASK, f.options);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("One integrated answer");
    expect(result.pendingApproval).toBeUndefined();
    expect(f.executeMember.mock.calls).toHaveLength(3);
    for (const [, input] of f.executeMember.mock.calls) expect(typeof input.approveTool).toBe("function");
  });

  it("an aborted waiting run records its cancelled trace to recordTo without a resume", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    withRiskyMember(f, riskyTool(), { memberId: "implementer-1", kind: "subtask" });
    const recorded: TraceEvent[] = [];
    const controller = new AbortController();
    const waiting = await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal, runId: "waiting-abort-run",
      recordTo: { sink: { record(event) { recorded.push(event); } } } });
    expect(waiting.status).toBe("waiting");
    controller.abort(new Error("cancel named team"));
    await vi.waitFor(() => expect(recorded.length).toBeGreaterThan(0), { timeout: 5_000 });
    expect(recorded.every((event) => event.runId === "waiting-abort-run")).toBe(true);
  }, 15_000);

  it("a dropped approval is released 10 minutes after its run settles, and resuming it then rejects as unknown", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "implementer-1", kind: "subtask" });
    const controller = new AbortController();
    const waiting = await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal });
    expect(waiting.status).toBe("waiting");
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      controller.abort(new Error("cancel named team"));
      const release = await vi.waitFor(() => {
        const call = timers.mock.calls.find((args) => args[1] === 600_000);
        expect(call).toBeDefined();
        return call![0] as unknown as () => void;
      }, { timeout: 5_000 });
      release();
    } finally {
      timers.mockRestore();
    }
    await expect(resume(waiting.pendingApproval?.approvalId, { approved: true }))
      .rejects.toMatchObject({ name: "TypeError", message: "No pending team approval has this id." });
    expect(risky.ran).toEqual([]);
  }, 15_000);

  it("a refusal whose response is undefined still fails that member's subtask", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: false, response: undefined });
    expect(done.status).toBe("partial");
    expect(row(done, "researcher-1", "subtask-1")).toMatchObject({ status: "failed", error: REFUSED });
    expect(risky.ran).toEqual([]);
  });

  it("a refusal whose response is blank still fails that member's subtask", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const risky = riskyTool();
    withRiskyMember(f, risky, { memberId: "researcher-1", kind: "subtask" });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: false, response: "   " });
    expect(done.status).toBe("partial");
    expect(row(done, "researcher-1", "subtask-1")).toMatchObject({ status: "failed", error: REFUSED });
    expect(risky.ran).toEqual([]);
  });

  it("the pending approval reads toolName only as an own string field", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    type Handler = NamedTeamMemberInput["approveTool"];
    f.executeMember.mockImplementation(async (memberId, input) => {
      if (memberId === "researcher-1" && input.kind === "subtask") {
        const request: object = Object.assign(Object.create({ toolName: "inherited_tool" }) as object,
          { id: "approval-request-1", callId: "c1", arguments: {}, reason: "risk", risk: "high" });
        await input.approveTool(request as unknown as Parameters<Handler>[0], {} as unknown as Parameters<Handler>[1]);
        return "artifact-subtask-1";
      }
      return input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`;
    });
    const waiting = await runNamedTeam(f.team.id, TASK, f.options);
    expect(waiting.status).toBe("waiting");
    expect(waiting.pendingApproval).toMatchObject({ memberId: "researcher-1", toolName: "", risk: "high" });
    const done = await resume(waiting.pendingApproval?.approvalId, { approved: true });
    expect(done.status).toBe("completed");
  });
});
