import { describe, expect, it } from "vitest";
import type { Message } from "./types.js";
import { runtimeToolJournalScopeFromHistory, runtimeToolJournalScopeFromPending } from "./runtime-tool-journal-checkpoint.js";

const CHECKPOINT_KEY = "omegaRuntimeToolJournalCheckpoint";
const COMMITTED_KEY = "omegaRuntimeToolJournalCommitted";

const pending = (marker: unknown): Message => ({ role: "assistant", content: "", metadata: { [CHECKPOINT_KEY]: marker } } as unknown as Message);
const checkpoint = (scope?: unknown): Record<string, unknown> => ({
  protocol: "omega-runtime-tool-journal-checkpoint/v1", occurrences: [],
  ...(scope === undefined ? {} : { scope })
});
const inheriting = (scope: unknown): Record<string, unknown> =>
  Object.assign(Object.create({ scope }) as Record<string, unknown>, checkpoint());

describe("tool journal checkpoint scope", () => {
  it("reads a scope the marker does not own as null, not the prototype's value", () => {
    expect(runtimeToolJournalScopeFromPending(pending(inheriting("run_evil")))).toBeNull();
  });

  it("reads an inherited scope on a committed marker as null", () => {
    const committed = Object.assign(Object.create({ scope: "run_evil" }) as Record<string, unknown>, {
      protocol: "omega-runtime-tool-journal-committed/v1", occurrences: []
    });
    const history = [{ role: "assistant", content: "", metadata: { [COMMITTED_KEY]: committed } }] as unknown as Message[];
    expect(runtimeToolJournalScopeFromHistory(history)).toBeNull();
  });

  it("reads a marker with no scope as null", () => {
    expect(runtimeToolJournalScopeFromPending(pending(checkpoint()))).toBeNull();
  });

  it("accepts an own plain scope", () => {
    expect(runtimeToolJournalScopeFromPending(pending(checkpoint("run_ok.1-x")))).toBe("run_ok.1-x");
    expect(runtimeToolJournalScopeFromPending(pending(checkpoint("a".repeat(200))))).toBe("a".repeat(200));
  });

  it.each([["empty", ""], ["201 characters", "a".repeat(201)], ["a space", "a b"], ["a slash", "a/b"], ["a number", 7], ["a newline", "ab\n"]])(
    "refuses a scope that is %s",
    (_label, scope) => {
      expect(() => runtimeToolJournalScopeFromPending(pending(checkpoint(scope)))).toThrow(
        new TypeError("Invalid runtime tool journal checkpoint scope.")
      );
    }
  );
});
