// @vitest-environment jsdom
// What a person changed on a tool call's approval stays with the question while they look at another page or another
// question: the card comes back with the changed arguments, the reason, and an Approve that means them. Before, the first
// amount was back without a word, and Approve sent it.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAllDrafts, draftedIds } from "../interrupts/kept-drafts.js";
import { ToolDecisionForm } from "./ToolDecisionForm.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const refund = (id: string, amount: number) =>
  ({
    id,
    kind: "tool",
    input: { order: "A-1042", amount },
    decisions: ["approve", "edit", "reject"],
    tool: {
      toolName: "issue_refund",
      callId: "c1",
      tag: null,
      risk: null,
      inputSchema: {
        type: "object",
        properties: {
          order: { type: "string", title: "Order", minLength: 1 },
          amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 500 },
        },
        required: ["order", "amount"],
        additionalProperties: false,
      },
    },
  }) as unknown as StudioInterrupt;

const decide = vi.fn();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  decide.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearAllDrafts();
});

const get = <T extends HTMLElement>(testId: string) =>
  host.querySelector<T>(`[data-testid="${testId}"]`)!;
const show = (interrupt: StudioInterrupt | undefined) =>
  act(() =>
    root.render(
      interrupt === undefined ? (
        <p>Runs</p>
      ) : (
        <ToolDecisionForm
          key={interrupt.id}
          interrupt={interrupt}
          busy={false}
          problems={new Map()}
          decide={decide}
        />
      ),
    ),
  );
const press = (testId: string) => act(() => Simulate.click(get(testId)));
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(() => {
    field.value = value;
    Simulate.change(field);
  });

it("brings the changed amount and the reason back, and approves that amount", () => {
  show(refund("ask-1", 300));
  press("tool-edit");
  press("tool-mode");
  type(get<HTMLTextAreaElement>("tool-raw"), JSON.stringify({ order: "A-1042", amount: 100 }));
  type(get<HTMLTextAreaElement>("decision-reason"), "Only the chair was broken");
  show(undefined);
  show(refund("ask-1", 300));
  expect(get<HTMLTextAreaElement>("tool-raw").value).toContain("100");
  expect(get<HTMLTextAreaElement>("decision-reason").value).toBe("Only the chair was broken");
  expect(get("decision-approve").textContent).toBe("Approve EUR 100 (was EUR 300)");
  press("decision-approve");
  expect(decide).toHaveBeenCalledWith("approve", "Only the chair was broken", {
    order: "A-1042",
    amount: 100,
  });
});

it("keeps each question's own, and leaves an untouched one as it came", () => {
  show(refund("ask-1", 300));
  press("tool-edit");
  press("tool-mode");
  type(get<HTMLTextAreaElement>("tool-raw"), JSON.stringify({ order: "A-1042", amount: 100 }));
  show(refund("ask-2", 40));
  expect(host.querySelector('[data-testid="tool-raw"]')).toBeNull();
  expect(get("tool-arguments").textContent).toContain("40");
  press("decision-approve");
  expect(decide).toHaveBeenLastCalledWith("approve", "");
  show(refund("ask-1", 300));
  expect(get("decision-approve").textContent).toBe("Approve EUR 100 (was EUR 300)");
});

it("leaves the opened editor open when the card is drawn anew, and counts nothing as typed", () => {
  show(refund("ask-1", 300));
  press("tool-edit");
  show(undefined);
  show(refund("ask-1", 300));
  expect(get("tool-form").dataset.editing).toBe("true");
  expect(get("decision-approve").textContent).toBe("Approve");
  expect(draftedIds(["ask-1"])).toEqual([]);
});

it("still blocks Approve on a changed value that does not check", () => {
  show(refund("ask-1", 300));
  press("tool-edit");
  press("tool-mode");
  type(get<HTMLTextAreaElement>("tool-raw"), JSON.stringify({ order: "A-1042", amount: 5000 }));
  show(undefined);
  show(refund("ask-1", 300));
  expect(get<HTMLButtonElement>("decision-approve").disabled).toBe(true);
  expect(get("decision-blocked").textContent).toContain("Approval is blocked.");
  press("decision-approve");
  expect(decide).not.toHaveBeenCalled();
});
