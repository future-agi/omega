import { describe, expect, it } from "vitest";
import { runControlRecord, type RunControlRecord } from "@omega/core";
import { RUN_CONTROL_SELF, runControlFromJson, runControlOfAnswer, runControlSummaryLine } from "./run-control-summary.js";

// The one summary line of every CLI control verb, and the reader for a server's `control` record (omega.run-control/v1).
const at = "2026-11-29T10:00:00.000Z";
const operator = { kind: "operator", display: "operator key" } as const;
function record(input: Partial<Parameters<typeof runControlRecord>[0]> = {}): RunControlRecord {
  return runControlRecord({ scope: "run", target: "run_1", action: "cancel", actor: operator, at, result: { status: "applied" }, ...input });
}

describe("run-control summary line", () => {
  it("RCS-01 the viewer's own action names you", () => {
    expect(runControlSummaryLine(record({ reason: "wrong input" }), { viewer: true })).toBe("Stopped by you: wrong input");
    expect(runControlSummaryLine(record({ action: "pause", reason: "lunch" }), { viewer: true })).toBe("Paused by you: lunch");
    expect(runControlSummaryLine(record({ action: "resume", reason: "back" }), { viewer: true })).toBe("Resumed by you.");
    expect(runControlSummaryLine(record(), { viewer: true })).toBe("Stopped by you.");
    expect(runControlSummaryLine(record({ action: "pause" }), { viewer: true })).toBe("Paused by you.");
  });
  it("RCS-02 another actor's record names its display", () => {
    expect(runControlSummaryLine(record({ reason: "budget" }))).toBe("Stopped by operator key: budget");
    expect(runControlSummaryLine(record({ action: "resume" }))).toBe("Resumed by operator key.");
  });
  it("RCS-03 a deployment record that lists cancelled runs counts them", () => {
    const affected = [{ runId: "a", from: "running", to: "cancelled" }, { runId: "b", from: "queued", to: "cancelled" }];
    const stop = record({ scope: "deployment", target: "sample", action: "emergency_stop", reason: "db migration", result: { status: "applied", affected } });
    expect(runControlSummaryLine(stop, { viewer: true })).toBe("Stopped by you: db migration (2 runs cancelled)");
    const one = record({ scope: "deployment", target: "sample", action: "emergency_stop", result: { status: "applied", affected: [affected[0]!] } });
    expect(runControlSummaryLine(one, { viewer: true })).toBe("Stopped by you (1 run cancelled).");
    expect(runControlSummaryLine(record({ scope: "deployment", target: "sample", action: "stop", reason: "maintenance" }), { viewer: true })).toBe("Stopped by you: maintenance");
  });
  it("RCS-04 a noop says the action was already in effect; a refusal is its message", () => {
    expect(runControlSummaryLine(record({ result: { status: "noop" } }), { viewer: true })).toBe("Already stopped.");
    expect(runControlSummaryLine(record({ action: "pause", result: { status: "noop" } }), { viewer: true })).toBe("Already paused.");
    const refusal = { kind: "state", code: "RUNCTL_ALREADY_SETTLED", message: "Run run_1 already ended (succeeded); start a new run to try again." } as const;
    expect(runControlSummaryLine(record({ result: { status: "refused", refusal } }), { viewer: true })).toBe(refusal.message);
  });
  it("RCS-05 the CLI's own principal is a user named you", () => {
    expect(RUN_CONTROL_SELF).toEqual({ kind: "user", display: "you" });
  });
});

describe("run-control record reader", () => {
  it("RCR-01 reads a server's control record and drops fields the schema does not have", () => {
    const sent = { ...record({ reason: "r", result: { status: "applied", affected: [{ runId: "run_1", from: "running", to: "cancelled" }] } }), extra: 1 };
    expect(runControlOfAnswer({ id: "run_1", control: sent })).toEqual(record({ reason: "r", result: { status: "applied", affected: [{ runId: "run_1", from: "running", to: "cancelled" }] } }));
  });
  it("RCR-02 refuses a record of another schema, an unknown action or actor kind, or a bad refusal code", () => {
    const good = record();
    for (const bad of [{ ...good, schema: "omega.run-control/v2" }, { ...good, action: "explode" }, { ...good, actor: { kind: "robot", display: "x" } },
      { ...good, result: { status: "refused", refusal: { kind: "state", code: "deployment_stopped", message: "m" } } },
      { ...good, result: { status: "maybe" } }, { ...good, target: "" }, null, [], "control"]) {
      expect(runControlFromJson(bad)).toBeUndefined();
    }
    expect(runControlOfAnswer({ id: "run_1" })).toBeUndefined();
  });
  it("RCR-03 reads conversation as the thread scope and ignores an inherited control", () => {
    expect(runControlFromJson({ ...record(), scope: "conversation" })?.scope).toBe("thread");
    const inherited = Object.create({ control: record() }) as object;
    expect(runControlOfAnswer(inherited)).toBeUndefined();
  });
});
