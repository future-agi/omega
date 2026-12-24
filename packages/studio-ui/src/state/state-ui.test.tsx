// The State tab shows a thread state's `ui` key as its own list (the generative UI messages the graph pushed): which
// component, which message it attaches to, and its props, beside the whole state. A state without one shows no list.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { StateView } from "./StateView.js";

const checkpoint = (state: object): StudioCheckpoint => ({
  id: "cp_1", phase: "after_superstep", superstep: 1, createdAt: "", completedNodeIds: ["agent"], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: [], state: state as StudioCheckpoint["state"]
});
const html = (state: object) => renderToStaticMarkup(
  <StateView checkpoint={checkpoint(state)} mode="pretty" setMode={() => undefined} detail="full" setDetail={() => undefined} />);

describe("the State tab's generative UI list", () => {
  it("lists each ui message of the state's values with its component, message and props", () => {
    const out = html({ values: { messages: [], ui: [
      { type: "ui", id: "ui_a", name: "RefundCard", props: { order: 7 }, metadata: { message_id: "m2" } },
      { type: "ui", id: "ui_b", name: "Chart", props: { points: 3 }, metadata: {} }
    ] } });
    expect(out).toContain('data-testid="state-ui"');
    expect(out.match(/data-testid="state-ui-item"/g)).toHaveLength(2);
    expect(out).toContain("RefundCard");
    expect(out).toContain("Chart");
    expect(out).toContain("m2");
    expect(out).toContain("ui_a");
  });

  it("shows no list when the state has no ui key, or an empty one", () => {
    expect(html({ values: { messages: [] } })).not.toContain('data-testid="state-ui"');
    expect(html({ values: { ui: [] } })).not.toContain('data-testid="state-ui"');
  });

  it("skips entries that are not ui messages", () => {
    const out = html({ values: { ui: [null, { type: "ui" }, { type: "ui", id: "ui_a", name: "Only", props: {}, metadata: {} }] } });
    expect(out.match(/data-testid="state-ui-item"/g)).toHaveLength(1);
  });
});

describe("the pretty state tree", () => {
  it("shows an empty list or object as its own line, with nothing to open; one with content folds", () => {
    const out = html({ toolResults: [], extra: {}, order: { id: 7 } });
    expect(out).toContain("0 items");
    expect(out).toContain("0 fields");
    expect(out.match(/<details/g)).toHaveLength(1);
    expect(out).toMatch(/data-path="\/order"><details/);
  });
});
