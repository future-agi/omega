// @vitest-environment jsdom
// The JSON box is marked invalid (aria-invalid, and its red border) only when its input really is: JSON that does not
// parse, or a missing required field that stops Run. An object sent to an Agent that takes one message still runs, so
// the quiet note under the box describes it without marking it invalid.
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
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Composer entryId={`r8q-${Math.random()}`} agent="Support" schema={schema} lastInput={undefined} phase={{ kind: "idle" }} busy={false}
    problem={undefined} onSend={vi.fn()} onCancel={() => undefined} onContinue={() => undefined} messageAgent={messageAgent} />));
  act(() => q("input-mode")!.click());
}
const q = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function type(text: string) {
  const area = q("run-input") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => { setter.call(area, text); area.dispatchEvent(new Event("input", { bubbles: true })); });
}
const invalid = () => q("run-input")!.getAttribute("aria-invalid");

describe("the JSON box is marked invalid only when its input is", () => {
  it("does not mark an object sent to an Agent that takes one message, and links the quiet note", () => {
    show(null, true);
    type('{"order_id": 7, "note": "gift"}');
    const note = q("input-json-shape");
    expect(note, "the quiet note shows").not.toBeNull();
    expect(invalid()).not.toBe("true");
    expect(q("run-input")!.getAttribute("aria-describedby")).toBe(note!.id);
  });
  it("marks JSON that does not parse", () => {
    show(null, true);
    type('{"order_id": 7 "note": "gift"}');
    expect(q("input-json-live"), "the JSON problem shows").not.toBeNull();
    expect(invalid()).toBe("true");
  });
  it("marks an input missing a required field, which stops Run", () => {
    show({ type: "object", required: ["order_id"], properties: { order_id: { type: "integer" }, note: { type: "string" } } }, false);
    type('{"note": "gift"}');
    expect(q("input-json-shape")?.textContent).toContain("needs order_id");
    expect(invalid()).toBe("true");
  });
});
