// @vitest-environment jsdom
// A LangGraph graph starts with any part of its state, and its schema lists every key of a TypedDict as required, also those
// its steps write. So the form and the JSON box ask for none of them; for every other agent a required field stays required.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LangGraphEntryScope } from "../interrupts/langgraph-entry.js";
import { Composer } from "./Composer.js";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => undefined,
  useConnection: () => undefined,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const text = { type: "string" };
const STATE = {
  type: "object",
  properties: { question: text, answer: text },
  required: ["question", "answer"],
};
const open = async (langGraph: boolean, schema: Record<string, unknown> | null = STATE) => {
  const send = vi.fn();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root.render(
      <LangGraphEntryScope value={langGraph}>
        <Composer
          entryId="museum"
          agent="Museum"
          schema={schema}
          lastInput={undefined}
          phase={{ kind: "idle" }}
          busy={false}
          problem={undefined}
          onSend={send}
          onCancel={() => undefined}
          onContinue={() => undefined}
        />
      </LangGraphEntryScope>,
    );
  });
  return send;
};
const field = (selector: string) =>
  host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
const type = async (selector: string, value: string) => {
  const element = field(selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(
      element,
      value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = (testId: string) =>
  act(async () => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!.click());
const QUESTION = "opening hours of the museum";

describe("a LangGraph graph with two keys in its state", () => {
  it("shows both, starts with the one that is filled in, and with none starts nothing", async () => {
    const send = await open(true);
    expect(field('[data-field="/answer"]')).not.toBeNull();
    await press("run-submit");
    expect(send).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Fill in at least one field.");
    await type('[data-field="/question"]', QUESTION);
    await press("run-submit");
    expect(send).toHaveBeenCalledWith({ question: QUESTION });
  });

  it("takes the same part of its state as JSON", async () => {
    const send = await open(true);
    await press("input-mode");
    await type("#run-input", JSON.stringify({ question: QUESTION }));
    expect(host.textContent).not.toContain("needs answer");
    await press("run-submit");
    expect(send).toHaveBeenCalledWith({ question: QUESTION });
  });

  it("is told to write fields, never a quoted text, when nothing says what it takes", async () => {
    await open(true, null);
    await type("#run-input", "Please handle claim C-301.");
    expect(host.textContent).toContain('for example {"messages": [{"role":"user","content":"…"}]}');
    expect(host.textContent).not.toContain("put it in double quotes");
  });
});

it("another agent's required fields stay required", async () => {
  const send = await open(false);
  await type('[data-field="/question"]', QUESTION);
  await press("run-submit");
  expect(send).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Fill in answer.");
});
