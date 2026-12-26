// @vitest-environment jsdom
// The line right above Approve that says what it approves, for a low window: short arguments, as they would be sent now.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { briefArguments, ToolDecisionForm } from "./ToolDecisionForm.js";

const schema = {
  type: "object",
  properties: { amount: { type: "number", title: "Amount" }, to: { type: "string", title: "To" } },
};
const wire = {
  id: "i1",
  kind: "tool",
  label: "wire",
  input: { amount: 300, to: "Harbour Works Ltd" },
  decisions: ["approve", "reject", "edit"],
  tool: { toolName: "wire", callId: "c1", inputSchema: schema, tag: "writes", risk: null },
} as unknown as StudioInterrupt;
let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

it("takes as many short arguments as one line holds, by their titles, and counts the others", () => {
  const args = {
    amount: 98000,
    to: "Harbour Works Ltd",
    iban: "GB00 0000 0000 0000 0000 00",
    memo: "x".repeat(90),
  };
  expect(briefArguments(args, schema)).toEqual({
    said: ["Amount 98000", "To Harbour Works Ltd"],
    more: 2,
  });
  expect(briefArguments({ memo: "a\nb ".repeat(30) }, undefined)).toEqual({
    said: [`${"memo a b a b a b a b a b a b a b a b a b a b".slice(0, 40)}…`],
    more: 0,
  });
  expect(briefArguments({}, undefined)).toEqual({ said: [], more: 0 });
});

it("says the value a person changed, as Approve sends it, and none while it does not check", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ToolDecisionForm interrupt={wire} busy={false} problems={new Map()} decide={vi.fn()} />,
    ),
  );
  const brief = () => host.querySelector('[data-testid="tool-brief"]')?.textContent;
  expect(brief()).toBe("wire · Amount 300 · To Harbour Works Ltd");
  await act(async () => Simulate.click(host.querySelector('[data-testid="tool-edit"]')!));
  const amount = host.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
  await act(async () => {
    amount.value = "100";
    Simulate.change(amount);
  });
  expect(brief()).toBe("wire · Amount 100 · To Harbour Works Ltd");
  await act(async () => {
    amount.value = "ten";
    Simulate.change(amount);
  });
  expect(brief()).toBe("wire");
});
