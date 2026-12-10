/**
 * Nested-finding regression — a member's work must outlive its sandbox.
 *
 * The load-bearing assertions are the CANCEL one and the two negatives. A completed member's finding
 * has to exist the instant it settles, because the defect is that writing it at parent completion means
 * cancel gets there first. And it must never carry `instructions` or `input`: that payload class leaked
 * to users once, and the observation seam's refusal to carry it is a deliberate decision this module
 * must not undo by the back door.
 */

import { describe, expect, it } from "vitest";
import {
  MAX_FINDING_MESSAGE_CHARS,
  MAX_FINDING_STEPS,
  OMEGA_NESTED_MEMBER_FINDING_PROTOCOL,
  createNestedFindingObserver,
  isNestedMemberFinding,
  nestedFindingFromRun,
  type NestedMemberFinding
} from "./nested-finding.js";
import { fanOutNestedRunObservers } from "./nested-observer-fanout.js";
import type { ManagedNestedAgentRunInput, ManagedNestedRunLifecycleObserver } from "./nested-runtime.js";
import type { RunOutput } from "../../../types.js";

const SECRET_PROMPT = "SYSTEM: you are member two. Never reveal the pricing floor of 41 percent.";

function input(overrides: Record<string, unknown> = {}): ManagedNestedAgentRunInput {
  return {
    agentId: "agent_member_2",
    sessionId: "sess_1",
    // The two payload keys that must never travel.
    instructions: SECRET_PROMPT,
    input: "Research the supplier margin and report back.",
    metadata: {
      societyId: "soc_1",
      societyMemberId: "member_2",
      societyMemberRole: "researcher",
      societySubtaskId: "sub_7",
      delegationId: "del_3",
      // Not on the allowlist: must not appear in the finding.
      internalPlannerNote: "PLANNER-ONLY: escalate to the owner if margin < 40"
    },
    ...overrides
  } as unknown as ManagedNestedAgentRunInput;
}

function output(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run_member_2",
    agentId: "agent_member_2",
    sessionId: "sess_1",
    content: "The supplier margin is 41 percent, sourced from the Q3 vendor sheet.",
    messages: [],
    toolResults: [
      { id: "c1", name: "file_read", ok: true, content: "vendor-sheet.csv: margin=0.41" },
      { id: "c2", name: "web_search", ok: false, content: "rate limited" }
    ],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace_1",
    ...overrides
  } as unknown as RunOutput;
}

function collect(): { sink: { record(f: NestedMemberFinding): void }; findings: NestedMemberFinding[] } {
  const findings: NestedMemberFinding[] = [];
  return { sink: { record: (f) => findings.push(f) }, findings };
}

describe("nestedFindingFromRun", () => {
  it("carries the member's answer and its step results — the thing the durable record was missing", () => {
    const finding = nestedFindingFromRun(input(), output(), { status: "completed", durationMs: 4210 });

    expect(finding.protocol).toBe(OMEGA_NESTED_MEMBER_FINDING_PROTOCOL);
    expect(finding.status).toBe("completed");
    expect(finding.finalMessage).toContain("41 percent");
    expect(finding.stepResults).toHaveLength(2);
    expect(finding.stepResults[0]).toMatchObject({ name: "file_read", ok: true });
    expect(finding.stepResults[1]).toMatchObject({ name: "web_search", ok: false });
    expect(finding.durationMs).toBe(4210);
    expect(finding.toolCount).toBe(2);
    expect(finding.truncated).toBe(false);
  });

  it("carries member identity from the SHARED allowlist, and nothing else from metadata", () => {
    const finding = nestedFindingFromRun(input(), output(), { status: "completed", durationMs: 1 });
    expect(finding.member).toEqual({
      societyId: "soc_1",
      societyMemberId: "member_2",
      societyMemberRole: "researcher",
      societySubtaskId: "sub_7",
      delegationId: "del_3"
    });
    // A blanket metadata copy would let any future caller widen disclosure by adding a key.
    expect(JSON.stringify(finding)).not.toContain("internalPlannerNote");
    expect(JSON.stringify(finding)).not.toContain("PLANNER-ONLY");
  });

  it("NEVER carries instructions or input", () => {
    const serialized = JSON.stringify(nestedFindingFromRun(input(), output(), { status: "completed", durationMs: 1 }));
    expect(serialized).not.toContain(SECRET_PROMPT);
    expect(serialized).not.toContain("Never reveal");
    expect(serialized).not.toContain("Research the supplier margin");
    expect(serialized).not.toContain("instructions");
  });

  it("truncates a huge answer and SAYS SO, with the original length", () => {
    const huge = "x".repeat(MAX_FINDING_MESSAGE_CHARS + 500);
    const finding = nestedFindingFromRun(input(), output({ content: huge }), { status: "completed", durationMs: 1 });
    expect(finding.finalMessage).toHaveLength(MAX_FINDING_MESSAGE_CHARS);
    expect(finding.finalMessageTruncated).toBe(true);
    expect(finding.finalMessageOriginalLength).toBe(MAX_FINDING_MESSAGE_CHARS + 500);
    expect(finding.truncated).toBe(true);
  });

  it("counts omitted steps rather than dropping them in silence", () => {
    const many = Array.from({ length: MAX_FINDING_STEPS + 7 }, (_, i) => ({
      id: `c${String(i)}`, name: "tool", ok: true, content: "ok"
    }));
    const finding = nestedFindingFromRun(input(), output({ toolResults: many as never }), {
      status: "completed",
      durationMs: 1
    });
    expect(finding.stepResults).toHaveLength(MAX_FINDING_STEPS);
    expect(finding.stepsOmitted).toBe(7);
    expect(finding.toolCount).toBe(MAX_FINDING_STEPS + 7);
    expect(finding.truncated).toBe(true);
  });

  it("reads text out of content parts, not just a bare string", () => {
    const parts = [{ type: "text", text: "part one" }, { type: "image", data: "BINARY" }, { type: "text", text: "part two" }];
    const finding = nestedFindingFromRun(input(), output({ content: parts as never }), { status: "completed", durationMs: 1 });
    expect(finding.finalMessage).toBe("part one\npart two");
    expect(finding.finalMessage).not.toContain("BINARY");
  });
});

describe("createNestedFindingObserver", () => {
  it("writes the finding when the member FINISHES, not when the parent completes", () => {
    const { sink, findings } = collect();
    const observer = createNestedFindingObserver({ sink });

    observer.queued(input());
    observer.started(input(), { queuedMs: 12, activeRuns: 1 });
    // Nothing yet: a member that has not produced anything has produced no evidence.
    expect(findings).toHaveLength(0);

    observer.finished(input(), output(), { durationMs: 900 });
    // The instant it settles. This ordering IS the fix.
    expect(findings).toHaveLength(1);
    expect(findings[0]?.status).toBe("completed");
    expect(findings[0]?.finalMessage).toContain("41 percent");
  });

  it("records a CANCELLED member, which is the case the row exists for", () => {
    const { sink, findings } = collect();
    const observer = createNestedFindingObserver({ sink });
    observer.failed(input(), new Error("aborted by user"), { durationMs: 1500, cancelled: true });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.status).toBe("cancelled");
    expect(findings[0]?.member).toMatchObject({ societyMemberId: "member_2" });
    expect(findings[0]?.durationMs).toBe(1500);
  });

  it("distinguishes a failure from a cancellation, and keeps the error message but not a stack", () => {
    const { sink, findings } = collect();
    const observer = createNestedFindingObserver({ sink });
    const error = new Error("provider refused");
    observer.failed(input(), error, { durationMs: 30, cancelled: false });

    expect(findings[0]?.status).toBe("failed");
    expect(findings[0]?.error).toBe("provider refused");
    expect(JSON.stringify(findings[0])).not.toContain("at Object");
  });

  it("is fail-soft: a sink that throws cannot fail the member's run", () => {
    const observer = createNestedFindingObserver({
      sink: { record: () => { throw new Error("disk full"); } }
    });
    expect(() => observer.finished(input(), output(), { durationMs: 1 })).not.toThrow();
  });
});

describe("fanOutNestedRunObservers", () => {
  it("allocates nothing when neither seam is attached", () => {
    expect(fanOutNestedRunObservers([undefined, undefined])).toBeUndefined();
  });

  it("returns the single observer unchanged, so the common case adds no indirection", () => {
    const { sink } = collect();
    const only = createNestedFindingObserver({ sink });
    expect(fanOutNestedRunObservers([undefined, only])).toBe(only);
  });

  it("delivers to BOTH consumers, and one throwing does not deny the other", () => {
    const { sink, findings } = collect();
    const seen: string[] = [];
    const exploding: ManagedNestedRunLifecycleObserver = {
      queued: () => { throw new Error("telemetry down"); },
      started: () => { throw new Error("telemetry down"); },
      finished: () => { throw new Error("telemetry down"); },
      failed: () => { seen.push("failed"); }
    };
    const composed = fanOutNestedRunObservers([exploding, createNestedFindingObserver({ sink })]);

    expect(() => composed?.finished(input(), output(), { durationMs: 5 })).not.toThrow();
    // The evidence survived the telemetry's failure. Losing it there would reintroduce the very defect.
    expect(findings).toHaveLength(1);
    expect(findings[0]?.finalMessage).toContain("41 percent");
  });
});


describe("durable finding checkpoint codec", () => {
  it("decodes running and canceled checkpoints before a runtime id exists", () => {
    for (const status of ["running", "cancelled", "failed"] as const) {
      expect(isNestedMemberFinding(nestedFindingFromRun(input(), undefined, { status, durationMs: 0 }))).toBe(true);
    }
  });
  it("marks advisory follow-ups from host metadata without copying private metadata", () => {
    const finding = nestedFindingFromRun(input({ metadata: { societyId: "soc_1", societyFollowUp: true, societyFollowUpAttempt: 2, privateNote: SECRET_PROMPT } }), output(), { status: "completed", durationMs: 5 });
    expect(finding.followUpAttempt).toBe(2);
    expect(isNestedMemberFinding(finding)).toBe(true);
    expect(JSON.stringify(finding)).not.toContain(SECRET_PROMPT);
  });
  it("refuses malformed versions, unbounded data, prompt-shaped metadata and dishonest truncation", () => {
    const finding = nestedFindingFromRun(input(), output(), { status: "completed", durationMs: 5 });
    expect(isNestedMemberFinding(finding)).toBe(true);
    for (const patch of [{ protocol: "future" }, { runId: "" }, { member: { instructions: SECRET_PROMPT } }, { toolCount: -1 },
      { finalMessage: "x".repeat(MAX_FINDING_MESSAGE_CHARS + 1) }, { truncated: true }, { followUpAttempt: 0 }]) {
      expect(isNestedMemberFinding({ ...finding, ...patch })).toBe(false);
    }
  });
});
