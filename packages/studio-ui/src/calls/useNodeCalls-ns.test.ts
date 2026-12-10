// A node's live text is the model text of its own namespace: two nodes with one id at different namespaces stay apart.
import { describe, expect, it } from "vitest";
import { liveAfterDelta } from "./useNodeCalls.js";

const delta = (text: string, ns?: string[]) => ({ model: "m", turn: 0, text, ...(ns === undefined ? {} : { ns }) });

describe("live text by node and namespace", () => {
  it("keeps same-id nodes at different namespaces apart", () => {
    const outer = (current: ReturnType<typeof liveAfterDelta>, text: string, ns?: string[]) => liveAfterDelta(current, delta(text, ns), []);
    let top = null as ReturnType<typeof liveAfterDelta>;
    let inner = null as ReturnType<typeof liveAfterDelta>;
    for (const [text, ns] of [["a", undefined], ["X", ["outer"]], ["b", []], ["Y", ["outer"]]] as const) {
      top = outer(top, text, ns as string[] | undefined);
      inner = liveAfterDelta(inner, delta(text, ns as string[] | undefined), ["outer"]);
    }
    expect(top?.text).toBe("ab");
    expect(inner?.text).toBe("XY");
  });

  it("a tool child's namespace is its own, not the node's", () => {
    expect(liveAfterDelta(null, delta("t", ["tool:c1"]), [])).toBeNull();
    expect(liveAfterDelta(null, delta("t", ["tool:c1"]), ["tool:c1"])?.text).toBe("t");
  });
});
