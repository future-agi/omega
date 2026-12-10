// @vitest-environment jsdom
import { act, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { RunOptionsSheet } from "../run-options/RunOptionsSheet.js";
import { useModalFocus } from "./useModalFocus.js";

let studio: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  studio = document.body.appendChild(document.createElement("div"));
  studio.className = "studio";
  root = createRoot(studio);
});
afterEach(() => {
  act(() => root.unmount());
  studio.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Compare() {
  const frame = useRef<HTMLElement>(null);
  useModalFocus(frame, undefined, undefined, true, true);
  return <aside ref={frame} className="drawer" role="dialog" aria-modal="true" aria-label="Compare"><button>Close Compare</button></aside>;
}

function Schedules() {
  const frame = useRef<HTMLDivElement>(null);
  useModalFocus(frame);
  return <div className="sheet-backdrop"><div ref={frame} role="dialog" aria-modal="true" aria-label="Schedules"><button>Close Schedules</button></div></div>;
}

const render = (children: ReactNode) => act(() => root.render(children));
const drawer = () => studio.querySelector<HTMLElement>(".drawer")!;
const backdrop = () => studio.querySelector<HTMLElement>(".sheet-backdrop")!;
const settings = <RunOptionsSheet value={DEFAULT_RUN_OPTIONS} close={() => undefined} onDone={() => undefined} />;

it("keeps a lone Compare drawer at its CSS layer below the Waiting popover", () => {
  render(<Compare />);
  expect(drawer().style.zIndex).toBe("");
});

it("raises the upper sheet and restores its CSS layer when it becomes the only sheet", () => {
  render(<><Compare /><Schedules /></>);
  expect(Number(backdrop().style.zIndex)).toBeGreaterThan(30);
  expect(drawer().style.zIndex).toBe("");
  render(<>{null}<Schedules /></>);
  expect(backdrop().style.zIndex).toBe("");
});

function openLinkedCompareUnderSettings() {
  render(<>{settings}{null}</>);
  render(<>{settings}<Compare /></>);
}

it("leaves linked Compare at its CSS layer and raises the Run settings backdrop", () => {
  openLinkedCompareUnderSettings();
  expect(drawer().style.zIndex).toBe("");
  expect(Number(backdrop().style.zIndex)).toBeGreaterThan(30);
});

it("gives Tab to Run settings after linked Compare opens", () => {
  openLinkedCompareUnderSettings();
  const first = studio.querySelector('[data-testid="option-multitask"]')!;
  expect(document.activeElement).toBe(first);
  const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  act(() => { first.dispatchEvent(event); });
  expect(document.activeElement).toBe(studio.querySelector('[data-testid="option-disconnect"]'));
  expect(event.defaultPrevented).toBe(true);
});
