import { readFileSync, writeFileSync } from "node:fs";

import { expect, it, vi } from "vitest";

import { readTranscriptCheckpointState, transcriptCheckpointPath } from "./harness-os/managed/agent-loop/checkpoint.js";
import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import {
  adapter, ANSWER, context, delegate, fixtureTool, isMember, MEMBER, OTHER, PIN, PIN_REF, result, toolCall,
} from "./subagent-model-round5.fixture.js";
import type { TraceEvent } from "./types.js";

const REVIEW = "reviewed_action";
const allowedList = { mode: "allowed-list", modelIds: [PIN_REF, `${OTHER.providerId}/${OTHER.modelId}`] } as const;

it.each([
  { label: "does not add a flag when the resumed pin differs from the matching report", policy: "allowed-list", report: PIN, resume: OTHER, mismatch: false },
  { label: "keeps the flag when the resumed pin matches the mismatching report", policy: "allowed-list", report: OTHER, resume: OTHER, mismatch: true },
  { label: "keeps the flag on same-pin replay", policy: "allowed-list", report: OTHER, resume: PIN, mismatch: true },
  { label: "leaves the flag absent on same-pin replay of a matching report", policy: "allowed-list", report: PIN, resume: PIN, mismatch: false },
  { label: "leaves the flag absent on inherit replay", policy: "inherit", report: OTHER, resume: OTHER, mismatch: false },
  { label: "reads a legacy checkpoint without reconstructing the flag", policy: "allowed-list", report: OTHER, resume: PIN, mismatch: true, legacy: true },
] as const)("(1) approval replay $label", async ({ policy, report, resume, mismatch, ...testCase }) => {
  const ctx = await context({ subagentModelPolicy: policy === "inherit" ? { mode: "inherit" } : allowedList });
  const approvedContext = { ...ctx, spec: { ...ctx.spec, approvalPolicy: { riskyActions: "require_approval" as const } } };
  const events: TraceEvent[] = [];
  const reviewed = vi.fn(async () => ({ ok: true }));
  const reply = { ...ANSWER, raw: { model: report.modelId } };
  const dispatch = adapter("dispatch", PIN, (request) => {
    if (isMember(request)) return reply;
    return toolCall(request.messages.some(({ role }) => role === "tool") ? REVIEW : "fixture_delegate");
  });
  const resumed = adapter("resume", resume, () => ANSWER);
  const newExecutor = (provider: typeof dispatch.provider) => createAgentLoopExecutor({
    provider,
    trace: { record: (event) => { events.push(event); } },
    buildTools: (_provider, _spec, _ctx, runtime) => [delegate(runtime), {
      ...fixtureTool(REVIEW, reviewed), annotations: { readOnly: false, risk: "high" },
    }],
  });

  const waiting = await newExecutor(dispatch.provider).executeTask({
    ...approvedContext,
    requestApproval: async () => ({ status: "suspend", request: {
      id: "approval-reviewed", taskId: ctx.task.id, agentId: ctx.spec.id, stepIndex: 0,
      command: [REVIEW], reason: "Fixture review.", requestedAt: ctx.task.createdAt, approvers: [],
    } }),
  });
  expect(waiting.kind).toBe("awaiting_approval");
  expect(reviewed).not.toHaveBeenCalled();
  expect(dispatch.generate.mock.calls.filter(([request]) => isMember(request))).toHaveLength(1);
  const served = { providerId: PIN.providerId, modelId: policy === "inherit" ? PIN.modelId : report.modelId };
  const flag = mismatch ? { servedModelMismatch: true } : {};
  const servedEvents = () => events.filter(({ kind }) => kind === "model.subagent.served").map(({ data }) => data);
  const expectedTrace = [{ ...served, nestedAgentId: expect.stringContaining(MEMBER), ...flag }];
  expect(servedEvents()).toEqual(expectedTrace);

  const checkpoint = readTranscriptCheckpointState(ctx.workspace.rootDir);
  expect(checkpoint?.memberModelAttribution).toMatchObject({ attempted: true, served });
  const legacy = "legacy" in testCase;
  if (legacy) {
    const path = transcriptCheckpointPath(ctx.workspace.rootDir);
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    persisted.memberModelAttribution = { attempted: true, served };
    writeFileSync(path, JSON.stringify(persisted));
  }

  const outcome = await newExecutor(resumed.provider).executeTask(approvedContext);
  expect(outcome.kind).toBe("completed");
  expect(reviewed).toHaveBeenCalledTimes(1);
  expect(resumed.generate.mock.calls.map(([request]) => isMember(request))).toEqual([false]);
  expect(servedEvents()).toEqual(expectedTrace);
  expect(result(outcome).subagentModel).toEqual({ ...served, policy, ...(!legacy ? flag : {}) });
});
