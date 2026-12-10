// Render the real AgentCard body and CardActions; do not invoke an unrendered draft prop.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

// ActionHost expands function components, not forwardRef objects. Delegate to the real
// forwardRef render function so its hooks and its descendant input callbacks both execute.
function RenderCard(props: AgentCardProps): ReactElement {
  return (AgentCard as unknown as { render(props: AgentCardProps, ref: null): ReactElement }).render(props, null);
}
let props: AgentCardProps;
let host: ActionHost | undefined;
const input = () => {
  const found = controls(host!.tree, "ask-box");
  expect(found).toHaveLength(1);
  expect(found[0]!.type).toBe("input");
  return found[0]!;
};
beforeEach(() => {
  props = {
    entry: { id: "support", label: "Support", kind: "workflow", runnable: true, loadError: null } as AgentCardProps["entry"],
    shape: { kind: "text" }, purpose: undefined, examples: [], last: undefined, now: 0,
    sending: false, onAsk: vi.fn(), onOpen: vi.fn()
  };
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("AgentCard draft custody", () => {
  it("reads the Home-owned text and sends input edits only to its draft callback", () => {
    const onChange = vi.fn();
    const original = "  Kept by Home  ";
    props = { ...props, draft: { text: original, onChange } };
    host = new ActionHost(() => <RenderCard {...props} />);
    expect(input().props.value).toBe(original);

    const typed = "  Exact edited text\n";
    input().props.onChange!({ target: { value: typed, checked: false } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(typed);
    expect(host.dirty, "typing must not update AgentCard's fallback local state").toBe(false);
    host.render();
    expect(input().props.value, "Home has not supplied a new value yet").toBe(original);

    props = { ...props, draft: { text: typed, onChange } };
    host.render();
    expect(input().props.value).toBe(typed);
    props = { ...props, draft: { text: "", onChange } };
    host.render();
    expect(input().props.value, "an empty Home draft is still controlled").toBe("");
    props = { ...props, draft: undefined };
    host.render();
    expect(input().props.value, "controlled edits never contaminated local fallback state").toBe("");
    expect(props.onAsk).not.toHaveBeenCalled();
  });

  it("keeps local input working when no Home draft is supplied", () => {
    host = new ActionHost(() => <RenderCard {...props} />);
    expect(input().props.value).toBe("");
    change(host, "ask-box", "Local fallback");
    expect(input().props.value).toBe("Local fallback");
    expect(props.onAsk).not.toHaveBeenCalled();
  });
});
