/**
 * The seams that join the Studio recorder to chat (orchestration-script-studio-recorder.ts): the interpreter host
 * wrapper that passes the sandbox receipt on, the gate decision classification, the gate wrapper that returns the
 * handler itself when recording is off, and the `omega chat` constructor that builds a recorder only when scripts are
 * on and the environment pair is set. No network, model or provider is used.
 */
import type { ToolApprovalDecision } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationSandboxReceipt } from "./orchestration-script-journal.js";
import {
  beginOrchestrationScriptRecordingCall, recordOrchestrationScriptGateRefusal, recordingInterpreterHost,
  type OrchestrationScriptRecordingCall, type OrchestrationScriptStudioRecorder, type OrchestrationScriptStudioRunEnd
} from "./orchestration-script-studio-recorder.js";
import { createChatOrchestrationScriptStudioRecorder } from "./orchestration-script-tool.js";
import { withOrchestrationScriptGateRecording } from "./approval-gate.js";

const DOCKER: OrchestrationSandboxReceipt = { backend: "docker", image: `node@sha256:${"a".repeat(64)}`, network: "none", probe: "ok" };

function fakeHost(kind: OrchestrationInterpreterHost["kind"], receipt?: OrchestrationSandboxReceipt) {
  const seen: unknown[] = [];
  const host: OrchestrationInterpreterHost = {
    kind,
    open: async (_input, options) => {
      seen.push(options);
      if (receipt !== undefined) options?.onSandboxReceipt?.(receipt);
      return { kind: "fake-session" } as never;
    }
  };
  return { host, seen };
}

function fakeCall() {
  const receipts: unknown[] = [];
  const call: OrchestrationScriptRecordingCall = {
    start: () => undefined,
    sandbox: (receipt) => { receipts.push(receipt); },
    end: () => undefined,
    fail: () => undefined
  };
  return { call, receipts };
}

function capturingRecorder() {
  const refusals: Parameters<OrchestrationScriptStudioRecorder["recordRefusal"]>[0][] = [];
  const starts: Parameters<OrchestrationScriptStudioRecorder["startRun"]>[0][] = [];
  const ends: OrchestrationScriptStudioRunEnd[] = [];
  const recorder: OrchestrationScriptStudioRecorder = {
    startRun: (input) => { starts.push(input); return { settle: (end) => { ends.push(end); } }; },
    recordRefusal: (input) => { refusals.push(input); }
  };
  return { recorder, refusals, starts, ends };
}

const CONTEXT = { sessionId: "chat-seams", userId: "fixture-operator" };
const SCRIPT = "// Seam check\nreturn 1;";
const engineInput = { script: SCRIPT, args: null, limits: {} as never, roster: [] } as never;

describe("recordingInterpreterHost", () => {
  it("passes the host's sandbox receipt to the current call and to the run's own callback", async () => {
    const { host, seen } = fakeHost("child-process", DOCKER);
    const { call, receipts } = fakeCall();
    const forwarded: unknown[] = [];
    const signal = new AbortController().signal;
    await recordingInterpreterHost(host, () => call).open(engineInput, { signal, onSandboxReceipt: (receipt) => { forwarded.push(receipt); } });
    expect(receipts).toEqual([DOCKER]);
    expect(forwarded).toEqual([DOCKER]);
    expect((seen[0] as { signal?: AbortSignal }).signal).toBe(signal);
  });

  it("hands the options through untouched when no call is being recorded", async () => {
    const { host, seen } = fakeHost("child-process", DOCKER);
    const options = { onSandboxReceipt: () => undefined };
    await recordingInterpreterHost(host, () => undefined).open(engineInput, options);
    expect(seen[0]).toBe(options);
  });

  it("reports the inline host as inline, as the run does", async () => {
    const { host } = fakeHost("inline");
    const { call, receipts } = fakeCall();
    const wrapped = recordingInterpreterHost(host, () => call);
    expect(wrapped.kind).toBe("inline");
    await wrapped.open(engineInput, {});
    expect(receipts).toEqual([{ backend: "inline", image: null, probe: "inline" }]);
  });
});

describe("beginOrchestrationScriptRecordingCall", () => {
  it("settles a started run from the tool result with the host's receipt; a paused run keeps its reason", () => {
    const { recorder, starts, ends } = capturingRecorder();
    const call = beginOrchestrationScriptRecordingCall(recorder, { script: SCRIPT, args: { secret: "x" } }, CONTEXT, "operator");
    call.start("osr-aaaaaaaaaaaaaaaa");
    call.sandbox({ backend: "bwrap", image: null, probe: "ok" });
    call.end({ status: "paused", reason: "wait_elapsed", attempt: 2, counts: { succeeded: 1, replayed: 2, failed: 1 }, logs: ["private"] });
    call.end({ status: "done" });
    expect(starts).toEqual([{ runId: "osr-aaaaaaaaaaaaaaaa", script: SCRIPT, approver: "operator", sessionId: "chat-seams" }]);
    expect(ends).toEqual([{ sandbox: { backend: "bwrap", image: null, probe: "ok" }, attempt: 2, status: "paused", reason: "wait_elapsed", lanes: { done: 3, failed: 1 } }]);
  });

  it("records a refusal before any run as auto under a fresh id, and nothing for a result that is not a refusal", () => {
    const { recorder, refusals, starts } = capturingRecorder();
    beginOrchestrationScriptRecordingCall(recorder, { script: SCRIPT }, CONTEXT, "operator").end({ ok: false, status: "refused", reason: "args_too_large" });
    beginOrchestrationScriptRecordingCall(recorder, { script: SCRIPT }, CONTEXT, "auto").end({ ok: false, reason: "background_runtime_not_ready" });
    beginOrchestrationScriptRecordingCall(recorder, {}, CONTEXT, "auto").end({ ok: false, reason: "missing_script" });
    expect(starts).toEqual([]);
    expect(refusals).toEqual([{ script: SCRIPT, approver: "auto", reason: "args_too_large", sessionId: "chat-seams" }]);
  });

  it("settles a started run as failed when the tool throws", () => {
    const { recorder, ends } = capturingRecorder();
    const call = beginOrchestrationScriptRecordingCall(recorder, { script: SCRIPT }, CONTEXT, "auto");
    call.start("osr-bbbbbbbbbbbbbbbb");
    call.fail();
    expect(ends).toEqual([{ sandbox: { backend: null, image: null, probe: "not_run" }, attempt: 0, status: "failed", reason: "tool_error", lanes: { done: 0, failed: 0 } }]);
  });
});

describe("recordOrchestrationScriptGateRefusal", () => {
  const decline = (metadata?: Record<string, unknown>): ToolApprovalDecision =>
    ({ approved: false, reason: "declined", ...(metadata !== undefined ? { metadata } : {}) }) as ToolApprovalDecision;

  it.each([
    { label: "a gate refusal code", decision: decline({ refusal: "agent_not_read_only" }), approver: "auto", reason: "agent_not_read_only" },
    { label: "plan mode", decision: decline({ posture: "plan" }), approver: "auto", reason: "plan_mode" },
    { label: "no interactive channel", decision: decline({ declineCause: "no_interactive_channel" }), approver: "auto", reason: "no_interactive_channel" },
    { label: "a card that timed out", decision: decline({ declineCause: "timed_out" }), approver: "auto", reason: "timed_out" },
    { label: "an interrupted card", decision: decline({ declineCause: "interrupted" }), approver: "operator", reason: "operator_interrupted" },
    { label: "an operator decline", decision: decline({ declineCause: "denied" }), approver: "operator", reason: "operator_declined" },
    { label: "a decline with no cause", decision: decline(), approver: "operator", reason: "operator_declined" }
  ])("classifies $label", ({ decision, approver, reason }) => {
    const { recorder, refusals } = capturingRecorder();
    recordOrchestrationScriptGateRefusal(recorder, { script: SCRIPT }, decision, CONTEXT);
    expect(refusals).toEqual([{ script: SCRIPT, approver, reason, sessionId: "chat-seams" }]);
  });

  it("records nothing for an approval or a call without a script, and names a missing owner", () => {
    const { recorder, refusals } = capturingRecorder();
    recordOrchestrationScriptGateRefusal(recorder, { script: SCRIPT }, { approved: true } as ToolApprovalDecision, CONTEXT);
    recordOrchestrationScriptGateRefusal(recorder, { args: {} }, decline(), CONTEXT);
    expect(refusals).toEqual([]);
    recordOrchestrationScriptGateRefusal(recorder, { script: SCRIPT }, decline(), undefined);
    expect(refusals).toEqual([{ script: SCRIPT, approver: "auto", reason: "approval_owner_missing" }]);
  });
});

describe("chat wiring", () => {
  it("returns the gate handler itself when recording is off", () => {
    const handler = async (): Promise<ToolApprovalDecision> => ({ approved: true }) as ToolApprovalDecision;
    expect(withOrchestrationScriptGateRecording(handler, null)).toBe(handler);
    expect(withOrchestrationScriptGateRecording(handler, undefined)).toBe(handler);
  });

  it("builds the chat recorder only when scripts are on and the environment pair is set", () => {
    const pair = { OMEGA_RUNS_SERVER: "http://127.0.0.1:4555", OMEGA_RUNS_TOKEN_FILE: "/fixture/runs.token" };
    expect(createChatOrchestrationScriptStudioRecorder([], { ...pair })).toBeNull();
    expect(createChatOrchestrationScriptStudioRecorder(["--orchestration-scripts"], {})).toBeNull();
    expect(createChatOrchestrationScriptStudioRecorder(["--orchestration-scripts", "--no-orchestration-scripts"], { ...pair })).toBeNull();
    expect(createChatOrchestrationScriptStudioRecorder(["--orchestration-scripts"], { ...pair })).not.toBeNull();
    expect(createChatOrchestrationScriptStudioRecorder([], { ...pair, OMEGA_ORCHESTRATION_SCRIPTS: "1" })).not.toBeNull();
  });
});
