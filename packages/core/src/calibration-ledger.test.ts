import { describe, it, expect } from "vitest";
import { buildCalibrationRecord } from "./calibration-ledger.js";

describe("buildCalibrationRecord", () => {
  it("flags the calibration gap: self-verified but NOT strong-verified ⇒ miscalibrated, not decisive", () => {
    const rec = buildCalibrationRecord({
      task: "do the thing",
      selfVerified: true,
      strongVerified: false,
      strongChecksExpected: true,
      lastReason: "passed only weak/existence checks",
    });
    expect(rec.miscalibrated).toBe(true);
    expect(rec.decisive).toBe(false);
    expect(rec.selfVerified).toBe(true);
    expect(rec.strongVerified).toBe(false);
  });

  it("a strong-verified task is decisive and NOT miscalibrated", () => {
    const rec = buildCalibrationRecord({
      task: "build a parser",
      selfVerified: true,
      strongVerified: true,
      strongChecksExpected: true,
      decisiveKinds: ["io_example"],
      examplesExtracted: 3,
    });
    expect(rec.decisive).toBe(true);
    expect(rec.miscalibrated).toBe(false);
    expect(rec.decisiveKinds).toEqual(["io_example"]);
    expect(rec.examplesExtracted).toBe(3);
  });

  it("truncates task to 120 chars and lastReason to 200 chars", () => {
    const rec = buildCalibrationRecord({
      task: "x".repeat(500),
      selfVerified: false,
      strongVerified: false,
      strongChecksExpected: false,
      lastReason: "y".repeat(500),
    });
    expect(rec.task.length).toBe(120);
    expect(rec.lastReason?.length).toBe(200);
  });

  it("leaves lastReason absent when not provided (no fabricated empty string)", () => {
    const rec = buildCalibrationRecord({
      task: "t",
      selfVerified: false,
      strongVerified: false,
      strongChecksExpected: false,
    });
    expect("lastReason" in rec).toBe(false);
    expect(rec.miscalibrated).toBe(false);
    expect(rec.decisive).toBe(false);
  });
});
