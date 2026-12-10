// The accepted-work request cap is 1 MiB of UTF-8 bytes, not 1 Mi UTF-16 units.
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRevisionWork } from "./revision-work.js";

afterEach(() => vi.unstubAllEnvs());
const runtime = { deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const input = (request: unknown) => ({ deploymentId: "dep-1", runId: "run-1", runtime, admittedGeneration: 1, attemptId: "attempt-1", revisionDigest: "sha256:abc", request });
const MIB = 1_048_576;

describe("revision work request size", () => {
  it("a request JSON over 1 MiB of UTF-8 bytes is refused even when it is under 1 Mi characters", () => {
    const request = { text: "é".repeat(700_000) }; // 700,000 characters, 1,400,000 bytes
    expect(JSON.stringify(request).length).toBeLessThan(MIB);
    expect(() => checkRevisionWork(input(request))).toThrow("Invalid revision work request");
  });

  it("(control) a request of 1 MiB of ASCII minus the JSON frame is accepted, and one byte over is refused", () => {
    const frame = JSON.stringify({ text: "" }).length;
    expect(checkRevisionWork(input({ text: "a".repeat(MIB - frame) })).requestJson.length).toBe(MIB);
    expect(() => checkRevisionWork(input({ text: "a".repeat(MIB - frame + 1) }))).toThrow("Invalid revision work request");
  });

  it("(control) a multi-byte request under 1 MiB of bytes is accepted", () => {
    expect(checkRevisionWork(input({ text: "é".repeat(400_000) })).requestJson.length).toBeGreaterThan(400_000);
  });
});
