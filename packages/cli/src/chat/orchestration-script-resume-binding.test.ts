import {
  InMemoryOmegaDurableTaskJournalStore,
  type JsonObject,
  type LocalSandbox,
  type ToolApprovalHandler,
  type ToolExecutionContext
} from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { orchestrationArgsSha256, orchestrationScriptSha256 } from "./orchestration-script-approval.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { ORCHESTRATION_PROCESS_INSTANCE, orchestrationArgsHash, orchestrationRunHeaderRecord } from "./orchestration-script-journal.js";
import { resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import type { OrchestrationLaneLauncher } from "./orchestration-script-lanes.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";

const ORIGINAL_CHAT = { sessionId: "binding-chat-a", userId: "binding-operator-a" };
const INPUT = { script: 'return await agent(args.prompt, { agent: "scout" });', args: { prompt: "original" } };
const RESUME = { ...INPUT, runId: RUN_A };
const CHANGED = { ...RESUME, args: { prompt: "revised" } };
const SANDBOX = { root: "/work" } as unknown as LocalSandbox;

function chat(
  journal: InMemoryOmegaDurableTaskJournalStore,
  launcher: OrchestrationLaneLauncher,
  identity = ORIGINAL_CHAT
) {
  const confirm = vi.fn(async () => true);
  const getRoster = () => TEST_ROSTER;
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getSubagents: getRoster,
    getLauncher: () => launcher,
    openJournal: () => journal,
    newRunId: () => RUN_A,
    host: createInlineInterpreterHost(),
    env: {}
  });
  const gate: ToolApprovalHandler = makeChatApproveTool(
    { stdout: { write: () => true }, env: {}, confirm }, true, SANDBOX, false, () => [],
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, getRoster
  );
  const context = (toolCallId: string) => ({ ...identity, toolCallId }) as ToolExecutionContext;
  return {
    confirm,
    async approve(callId: string, input: JsonObject) {
      expect(await gate({
        id: `approval-${callId}`, callId, toolName: tool.name, arguments: input, reason: "high risk", risk: "high",
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
      }, context(callId))).toMatchObject({ approved: true });
    },
    execute: (callId: string, input: JsonObject) => tool.execute(input, context(callId))
  };
}

async function pausedRun(callId: string) {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const original = chat(journal, { async launch() { return { status: "deferred", reason: "fixture pause" }; } });
  await original.approve(callId, INPUT);
  expect(await original.execute(callId, INPUT)).toMatchObject({ status: "paused", runId: RUN_A });
  return journal;
}

describe("orchestration resume approval binding", () => {
  it.each([
    ["chat session", { ...ORIGINAL_CHAT, sessionId: "binding-chat-b" }],
    ["principal", { ...ORIGINAL_CHAT, userId: "binding-operator-b" }]
  ] as const)("does not share a pending approval with another %s", async (field, identity) => {
    const journal = await pausedRun(`seed-${field}`);
    const launcher = new FakeLaneLauncher();
    const original = chat(journal, launcher);
    const other = chat(journal, launcher, identity);
    const callId = `resume-${field}`;
    await original.approve(callId, RESUME);

    const result = await other.execute(callId, RESUME);
    expect.soft(result).toMatchObject({ status: "refused", reason: "fresh_approval_required" });
    expect.soft(launcher.launches).toHaveLength(0);
    expect(other.confirm).not.toHaveBeenCalled();

    // The failed lookup must not consume the owner's approval.
    expect(await original.execute(callId, CHANGED)).toMatchObject({ status: "refused", reason: "script_not_approved" });
  });

  it("requires new approval before resuming with a different args hash", async () => {
    const journal = await pausedRun("seed-args");
    const launcher = new FakeLaneLauncher();
    const session = chat(journal, launcher);
    const header = (await journal.list({ epochId: RUN_A })).find((record) => record.stepId === "run/attempt/1");
    expect.soft(header?.input).toMatchObject({ approvedArgsSha256: orchestrationArgsSha256(INPUT.args) });

    for (const callId of ["resume-args", "retry-resume-args"]) {
      const result = await session.execute(callId, CHANGED);
      expect.soft(result).toMatchObject({ status: "refused", reason: expect.stringMatching(/^(fresh_approval_required|script_not_approved)$/) });
      expect.soft(launcher.launches).toHaveLength(0);
    }

    await session.approve("approve-changed-args", CHANGED);
    expect(await session.execute("approve-changed-args", CHANGED)).toMatchObject({ status: "done", result: "answer:revised" });
    expect(launcher.launches.map((lane) => lane.prompt)).toEqual(["revised"]);
    const headers = (await journal.list({ epochId: RUN_A })).filter((record) => record.stepId.startsWith("run/attempt/"));
    expect(headers.map((record) => record.input)).toContainEqual(expect.objectContaining({
      freshApproval: true, approvedArgsSha256: orchestrationArgsSha256(CHANGED.args)
    }));
    expect(await session.execute("resume-original-args", RESUME)).toMatchObject({ status: "refused", reason: "fresh_approval_required" });
    expect(launcher.launches.map((lane) => lane.prompt)).toEqual(["revised"]);
  });

  it("requires approval for a new lane when an earlier journal lacks the approved args hash", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const scriptHash = orchestrationScriptSha256(INPUT.script);
    await journal.save(orchestrationRunHeaderRecord({
      runId: RUN_A, attempt: 1, scriptHash, argsHash: orchestrationArgsHash(INPUT.args),
      approvedScriptSha256: scriptHash, approver: "operator", freshApproval: true,
      sessionId: ORIGINAL_CHAT.sessionId, principalId: `user:${ORIGINAL_CHAT.userId}`,
      processInstance: ORCHESTRATION_PROCESS_INSTANCE,
      limits: resolveOrchestrationScriptLimits({}), rosterIds: ["scout"]
    }));
    const launcher = new FakeLaneLauncher();
    const session = chat(journal, launcher);
    expect(await session.execute("resume-older-journal", RESUME)).toMatchObject({ status: "refused", reason: "fresh_approval_required" });
    expect(launcher.launches).toHaveLength(0);
  });

  it("replays completed lanes without fresh approval when changed args require no new lane", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const launcher = new FakeLaneLauncher();
    const session = chat(journal, launcher);
    const script = 'const answer = await agent("fixture"); return [answer, args.note];';
    const input = { script, args: { note: "original" } };
    await session.approve("complete-before-replay", input);
    expect(await session.execute("complete-before-replay", input)).toMatchObject({ status: "done", result: ["answer:fixture", "original"] });

    const replay = await session.execute("replay-changed-args", { script, args: { note: "revised" }, runId: RUN_A });
    expect(replay).toMatchObject({ status: "done", result: ["answer:fixture", "revised"], counts: { replayed: 1, launched: 0 } });
    expect(launcher.launches).toHaveLength(1);
  });
});
