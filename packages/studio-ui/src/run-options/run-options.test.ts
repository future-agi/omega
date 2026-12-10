// Run options: only what differs from the defaults is sent, and one line under Run says so.
import { describe, expect, it } from "vitest";
import { STUDIO_MAX_AFTER_SECONDS } from "@omega/studio-protocol";
import { DEFAULT_RUN_OPTIONS, parseAfterSeconds, runOptionsNote, runPolicyOf } from "./run-options.js";

describe("run options", () => {
  it("send nothing by default; send and say each option that differs", () => {
    expect(runPolicyOf(DEFAULT_RUN_OPTIONS)).toEqual({});
    expect(runOptionsNote(DEFAULT_RUN_OPTIONS)).toBeUndefined();
    const options = { multitaskStrategy: "enqueue", onDisconnect: "cancel", afterSeconds: 2, durability: "exit" } as const;
    expect(runPolicyOf(options)).toEqual({ multitaskStrategy: "enqueue", onDisconnect: "cancel", afterSeconds: 2, durability: "exit" });
    expect(runOptionsNote(options)).toBe("If busy: queue the new turn · Cancel if this page closes · Starts after 2 s · Steps kept only when the turn stops");
  });

  it("a typed delay is whole seconds >= 0 with no one-day cap; anything else is no delay", () => {
    expect(["0", "7", "86401", "604800", "999999"].map(parseAfterSeconds)).toEqual([0, 7, 86_401, 604_800, 999_999]);
    expect(["1.5", "0.5", "-1", "soon", ""].map(parseAfterSeconds)).toEqual([0, 0, 0, 0, 0]);
    expect(parseAfterSeconds("1e15")).toBe(STUDIO_MAX_AFTER_SECONDS);
  });
});
