// @vitest-environment jsdom
// The JSON box's hint and its checks come from what the run really takes. An Agent entry with no input schema (the
// fixture's Support) takes one message: any other JSON is sent to it as its text, so an object is flagged before Run in
// words that say what to write, and the hint never says objects are refused. An entry whose schema lists fields names
// them, and an input missing a required one is flagged as it is typed, before Run (which it blocks).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";
import type { InputSchema } from "./composer-shape.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function show(schema: InputSchema | null, messageAgent: boolean) {
  const onSend = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Composer entryId={`r8-${Math.random()}`} agent="Support" schema={schema} lastInput={undefined} phase={{ kind: "idle" }} busy={false}
    problem={undefined} onSend={onSend} onCancel={() => undefined} onContinue={() => undefined} messageAgent={messageAgent} />));
  return onSend;
}
const q = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function type(text: string) {
  const area = q("run-input") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => { setter.call(area, text); area.dispatchEvent(new Event("input", { bubbles: true })); });
}
const status = () => q("input-status")?.textContent ?? "";

describe("Support (an Agent with no input schema) in Advanced input", () => {
  it("flags an object before Run: it is sent as one message, and the words say to write the message in double quotes", () => {
    show(null, true);
    act(() => q("input-mode")!.click());
    type('{"order_id": 7, "note": "gift"}');
    const flag = q("input-json-shape");
    expect(flag, "an object is flagged under the box").not.toBeNull();
    expect(flag!.textContent).toContain("sent as one message");
    expect(flag!.textContent).toContain("double quotes");
    // Run still goes: the flag informs, quietly (announced), not in the red of a problem that stops Run.
    expect(flag!.classList.contains("composer-note"), "a quiet note").toBe(true);
    expect(flag!.classList.contains("form-problem"), "not a form problem").toBe(false);
    expect(flag!.getAttribute("role")).toBe("status");
    expect(q("run-input")!.getAttribute("aria-describedby")).toBe(flag!.id);
    // The hint says what runs: one message, and other JSON goes as its text; never that an object is refused.
    expect(q("input-note")!.textContent).toContain("Any other JSON is sent as its text");
  });
  it("says nothing about a message in double quotes: that is what Support takes", () => {
    show(null, true);
    act(() => q("input-mode")!.click());
    type('"Where is my order?"');
    expect(q("input-json-shape")).toBeNull();
    expect(status()).not.toContain("not an object");
  });
});

describe("an entry whose schema lists fields", () => {
  const schema: InputSchema = {
    type: "object", required: ["order_id"],
    properties: { order_id: { type: "integer" }, note: { type: "string" } }
  };
  it("names the fields in the hint and flags a missing required one before Run, which it blocks", () => {
    const onSend = show(schema, false);
    act(() => q("input-mode")!.click());
    expect(q("input-note")!.textContent).toContain("order_id");
    expect(q("input-note")!.textContent).toContain("note (optional)");
    type('{"note": "gift"}');
    expect(q("input-json-shape")?.textContent).toContain("needs order_id");
    expect(q("input-json-shape")!.classList.contains("form-problem"), "a missing field stops Run: a form problem").toBe(true);
    act(() => (q("run-submit") as HTMLButtonElement).click());
    expect(onSend).not.toHaveBeenCalled();
    type('{"order_id": 7, "note": "gift"}');
    expect(q("input-json-shape")).toBeNull();
  });
});
