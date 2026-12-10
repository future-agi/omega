// @vitest-environment jsdom
// One close control for every chunk sheet and drawer frame: the header's cross icon button with a spoken name, the
// same as the Run record, Subagents and Settings use. Each keeps the test id and name it had.
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DrawerChunkShell, ModalDrawerShell } from "./chunk-frame.js";
import { RunsShell } from "../runs/runs-frame.js";
import { EvaluatorsShell } from "../evaluators/evaluators-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return host;
}

const frames: readonly { readonly name: string; readonly element: (close: () => void) => ReactElement; readonly control: string; readonly label: string }[] = [
  { name: "Runs", element: (close) => <RunsShell close={close} failed={false} />, control: '[data-testid="runs-close"]', label: "Close" },
  { name: "Evaluators", element: (close) => <EvaluatorsShell close={close} failed={false} />, control: '[data-testid="evaluators-close"]', label: "Close" },
  { name: "Run record", element: (close) => <DrawerChunkShell title="Run record" close={close} failed={false} />, control: '[aria-label="Close run record"]', label: "Close run record" },
  { name: "Edit state", element: (close) => <ModalDrawerShell title="Edit state" close={close} failed={false} />, control: "header button", label: "Close" }
];

it.each(frames)("the $name frame closes from the header's cross icon button", async ({ element, control, label }) => {
  const close = vi.fn();
  const host = await mount(element(close));
  const buttons = host.querySelectorAll("header button");
  expect(buttons).toHaveLength(1);
  const button = host.querySelector<HTMLButtonElement>(control);
  expect(button).toBe(buttons[0]);
  expect(button?.className).toBe("icon-button");
  expect(button?.getAttribute("aria-label")).toBe(label);
  expect(button?.textContent).toBe("");
  expect(button?.querySelector("svg")).not.toBeNull();
  await act(async () => { button!.click(); });
  expect(close).toHaveBeenCalledOnce();
});

it("draws the same close control in every frame", async () => {
  const shapes = await Promise.all(frames.map(async ({ element }) => {
    const button = (await mount(element(() => undefined))).querySelector("header button")!;
    return button.cloneNode(true) as HTMLElement;
  }));
  const shape = (button: HTMLElement) => { button.removeAttribute("aria-label"); button.removeAttribute("data-testid"); return button.outerHTML; };
  expect(new Set(shapes.map(shape)).size).toBe(1);
});
