import { describe, expect, it } from "vitest";
import {
  OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL,
  RuntimeToolJournalSequencer
} from "./runtime-tool-journal.js";

describe("RuntimeToolJournalSequencer", () => {
  it("ignores provider call ids and canonicalizes argument object keys", () => {
    const first = new RuntimeToolJournalSequencer().identify({
      id: "call_0",
      name: "browser",
      arguments: { action: "open", nested: { z: 2, a: 1 } }
    });
    const replay = new RuntimeToolJournalSequencer().identify({
      id: "provider-generated-different-id",
      name: "browser",
      arguments: { nested: { a: 1, z: 2 }, action: "open" }
    });

    expect(replay.stepId).toBe(first.stepId);
    expect(replay.fingerprint).toBe(first.fingerprint);
    expect(first.input.protocol).toBe(OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL);
  });

  it("assigns distinct, deterministic occurrences to intentional repeated calls", () => {
    const sequence = new RuntimeToolJournalSequencer();
    const first = sequence.identify({ id: "call_0", name: "probe", arguments: {} });
    const second = sequence.identify({ id: "call_0", name: "probe", arguments: {} });

    expect(first.occurrence).toBe(1);
    expect(second.occurrence).toBe(2);
    expect(second.stepId).not.toBe(first.stepId);

    const replay = new RuntimeToolJournalSequencer();
    expect(replay.identify({ id: "x", name: "probe", arguments: {} }).stepId).toBe(first.stepId);
    expect(replay.identify({ id: "y", name: "probe", arguments: {} }).stepId).toBe(second.stepId);
  });

  it("continues occurrence numbering from committed checkpoint calls", () => {
    const prior = { id: "historical-call", name: "probe", arguments: { value: "same" } };
    const resumed = new RuntimeToolJournalSequencer([prior]);
    const next = resumed.identify({ id: "new-provider-id", name: "probe", arguments: { value: "same" } });

    expect(next.occurrence).toBe(2);
    expect(next.stepId).toMatch(/-2$/);
  });

  it("does not collide distinct arguments that reuse the same positional call id", () => {
    const sequence = new RuntimeToolJournalSequencer();
    const first = sequence.identify({ id: "call_0", name: "probe", arguments: { value: "first" } });
    const second = sequence.identify({ id: "call_0", name: "probe", arguments: { value: "second" } });

    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(second.stepId).not.toBe(first.stepId);
  });
});
