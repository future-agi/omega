import { describe, expect, it } from "vitest";
import {
  RUN_CONTROL_SCHEMA, normalizeRunControlEventName, normalizeRunControlScope, runCancelledReplyText, runControlReasonProblem, runControlRecord,
  runControlRefusal, runEmergencyStoppedText, scrubRunControlReason, runHeldWhileStoppedText, runRecordStopReason, runResumedText, runStoppedText, runWorkingText
} from "./index.js";

describe("omega.run-control/v1", () => {
  it("builds a record with the schema and without empty optional fields", () => {
    const record = runControlRecord({ scope: "run", target: "run_1", action: "cancel", actor: { kind: "user", display: "Nikhil" }, reason: " ",
      at: "2026-11-29T12:00:00.000Z", result: { status: "applied", affected: [{ runId: "run_1", from: "running", to: "cancelled" }] } });
    expect(record).toEqual({ schema: RUN_CONTROL_SCHEMA, scope: "run", target: "run_1", action: "cancel", actor: { kind: "user", display: "Nikhil" },
      at: "2026-11-29T12:00:00.000Z", result: { status: "applied", affected: [{ runId: "run_1", from: "running", to: "cancelled" }] } });
  });
  it("maps refusal codes to their kind", () => {
    expect(runControlRefusal("RUNCTL_ALREADY_SETTLED", "Run run_1 already ended.")).toEqual({ kind: "state", code: "RUNCTL_ALREADY_SETTLED", message: "Run run_1 already ended." });
    expect(runControlRefusal("RUNCTL_NOT_ALLOWED", "x").kind).toBe("policy");
  });
  it("accepts conversation as an alias of thread and run.canceled as an alias of run.cancelled", () => {
    expect(normalizeRunControlScope("conversation")).toBe("thread");
    expect(normalizeRunControlScope("workspace")).toBe("workspace");
    expect(normalizeRunControlScope("galaxy")).toBeUndefined();
    expect(normalizeRunControlEventName("run.canceled")).toBe("run.cancelled");
    expect(normalizeRunControlEventName("run.control")).toBe("run.control");
  });
  it("bounds a reason to 280 printable characters", () => {
    expect(runControlReasonProblem(undefined)).toBeUndefined();
    expect(runControlReasonProblem("bad deploy")).toBeUndefined();
    expect(runControlReasonProblem("x".repeat(281))).toMatch(/at most 280/);
    expect(runControlReasonProblem("a\nb")).toMatch(/printable/);
    expect(runControlReasonProblem(4)).toMatch(/string/);
  });
  it("says who stopped, resumed or cancelled, in the agreed words", () => {
    const actor = { display: "Nikhil" };
    expect(runStoppedText(actor, "bad deploy")).toBe("Stopped by Nikhil: bad deploy");
    expect(runStoppedText(actor)).toBe("Stopped by Nikhil.");
    expect(runStoppedText(actor, "x", { viewer: true })).toBe("You stopped this run. What it finished is kept.");
    expect(runEmergencyStoppedText(actor)).toBe("Stopped by Nikhil; the running reply was cancelled.");
    expect(runEmergencyStoppedText(actor, "leak")).toBe("Stopped by Nikhil: leak. The running reply was cancelled.");
    expect(runHeldWhileStoppedText(actor)).toBe("This agent is stopped by Nikhil. It will answer after it is resumed.");
    expect(runResumedText(actor)).toBe("Resumed by Nikhil.");
    expect(runCancelledReplyText(actor)).toBe("Stopped by Nikhil before it finished. Send your message again to run it.");
    expect(runWorkingText()).toBe("Working…");
    expect(runWorkingText("search_web")).toBe("Working… search_web");
  });
  it("gives a stopped run a closed statusReason word", () => {
    expect(runRecordStopReason({ actor: { kind: "user", display: "a" } })).toBe("cancelled_by_user");
    expect(runRecordStopReason({ actor: { kind: "operator", display: "a" } })).toBe("stopped_by_operator");
    expect(runRecordStopReason({ actor: { kind: "user", display: "a" }, emergency: true })).toBe("deployment_emergency_stop");
  });
  it("scrubs a reason to plain text with secrets redacted", () => {
    const key = "sk-ant-api03-" + "A".repeat(40);
    const record = runControlRecord({ scope: "run", target: "r", action: "cancel", actor: { kind: "user", display: "a" }, reason: `leaked ${key}\u202e here`,
      at: "2026-11-29T12:00:00.000Z", result: { status: "applied" } });
    expect(record.reason).not.toContain(key);
    expect(record.reason).not.toContain("\u202e");
    expect(scrubRunControlReason("plain words")).toBe("plain words");
  });
});
