import { describe, expect, it } from "vitest";

import { LIVE_TAIL_CAP_BYTES, LiveStepOutputRegistry } from "./live-output.js";

describe("live step output registry", () => {
  it("returns undefined for an unknown task and for a task with no output", () => {
    const reg = new LiveStepOutputRegistry();
    expect(reg.read("t")).toBeUndefined();
    reg.append("t", 0, "stdout", "");
    expect(reg.read("t")).toBeUndefined();
  });

  it("reads stdout then stderr in a fixed order regardless of arrival order", () => {
    const reg = new LiveStepOutputRegistry();
    reg.append("t", 2, "stderr", "err");
    reg.append("t", 2, "stdout", "o1");
    reg.append("t", 2, "stdout", "o2");
    expect(reg.read("t")).toEqual([
      { stepIndex: 2, stream: "stdout", text: "o1o2", truncated: false },
      { stepIndex: 2, stream: "stderr", text: "err", truncated: false }
    ]);
  });

  it("keeps only the most recent bytes and says it truncated", () => {
    const reg = new LiveStepOutputRegistry(8);
    reg.append("t", 0, "stdout", "0123456789");
    reg.append("t", 0, "stdout", "AB");
    const [out] = reg.read("t")!;
    expect(out!.text).toBe("456789AB");
    expect(out!.truncated).toBe(true);
    expect(Buffer.byteLength(out!.text)).toBe(8);
  });

  it("is not marked truncated at exactly the cap", () => {
    const reg = new LiveStepOutputRegistry(4);
    reg.append("t", 0, "stdout", "abcd");
    expect(reg.read("t")![0]!.truncated).toBe(false);
  });

  it("defaults to the documented 64 KiB cap", () => {
    const reg = new LiveStepOutputRegistry();
    reg.append("t", 0, "stdout", "x".repeat(LIVE_TAIL_CAP_BYTES + 10));
    expect(Buffer.byteLength(reg.read("t")![0]!.text)).toBe(LIVE_TAIL_CAP_BYTES);
  });

  it("a new step index replaces the prior step's buffer; tasks are independent", () => {
    const reg = new LiveStepOutputRegistry();
    reg.append("a", 0, "stdout", "first");
    reg.append("b", 0, "stdout", "other");
    reg.append("a", 1, "stdout", "second");
    expect(reg.read("a")).toEqual([{ stepIndex: 1, stream: "stdout", text: "second", truncated: false }]);
    expect(reg.read("b")![0]!.text).toBe("other");
  });

  it("clearTask drops the buffer and is idempotent", () => {
    const reg = new LiveStepOutputRegistry();
    reg.append("a", 0, "stdout", "x");
    reg.clearTask("a");
    reg.clearTask("a");
    expect(reg.read("a")).toBeUndefined();
  });
});
