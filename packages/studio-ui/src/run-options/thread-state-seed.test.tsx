import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunOptionsSheet, type RunOptionsSheetProps } from "./RunOptionsSheet.js";
import { canSeedFromThreadState, DEFAULT_RUN_OPTIONS, runOptionsNote, runPolicyOf } from "./run-options.js";

const sheet = (props: Partial<RunOptionsSheetProps> & { readonly canSeed?: boolean }) =>
  renderToStaticMarkup(<RunOptionsSheet {...({ value: { ...DEFAULT_RUN_OPTIONS, fromThreadState: true }, close: () => undefined, onDone: () => undefined, ...props } as RunOptionsSheetProps)} />);

describe("the last turn's results for the next turn", () => {
  it("run settings offer them only where they can be given, and say where a tool finds them and what is not carried over", () => {
    const offered = sheet({ canSeed: true } as never);
    expect(offered).toContain('data-testid="option-thread-state"');
    expect(offered).toContain('checked=""');
    expect(offered).toContain("Give the next turn the last turn&#x27;s results");
    expect(offered).toContain("context.metadata.threadState.values. The shared state begins from its defaults.");
    expect(sheet({ canSeed: true, stateless: true } as never)).not.toContain("option-thread-state");
    expect(sheet({})).not.toContain("option-thread-state");
  });

  it("the note says a turn gets them only where they are sent; offered on a workflow conversation with a turn", () => {
    expect(runOptionsNote({ ...DEFAULT_RUN_OPTIONS, fromThreadState: true }, true)).toBe("Gets the last turn's results");
    expect(runOptionsNote({ ...DEFAULT_RUN_OPTIONS, fromThreadState: true }, false)).toBeUndefined();
    expect(runPolicyOf({ ...DEFAULT_RUN_OPTIONS, fromThreadState: true })).toEqual({});
    expect(canSeedFromThreadState({ threadId: "t", kind: "workflow", hasTurns: true })).toBe(true);
    expect(canSeedFromThreadState({ threadId: "t", kind: "bridge", hasTurns: true })).toBe(false);
    expect(canSeedFromThreadState({ threadId: "t", kind: "omega-agent", hasTurns: true })).toBe(false);
    expect(canSeedFromThreadState({ threadId: undefined, kind: "workflow", hasTurns: true })).toBe(false);
    expect(canSeedFromThreadState({ threadId: "t", kind: undefined, hasTurns: true })).toBe(false);
    expect(canSeedFromThreadState({ threadId: "t", kind: "workflow", hasTurns: false })).toBe(false);
  });
});
