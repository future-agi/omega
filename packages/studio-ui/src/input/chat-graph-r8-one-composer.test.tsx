// @vitest-environment jsdom
// Chat and an Agent's Graph draw one message box (ComposerBox): the same frame, the same box and placeholder, Send at
// the row's end. Graph's own choices (Advanced input, Project, Run several, Run settings) sit behind one Options button,
// there before and after a turn; Chat has none of them. Opened, the choices come right after Options in Tab order and
// Escape closes them, back to Options.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Composer as ChatComposer } from "../chat/Composer.js";
import { Composer } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function mount(element: React.ReactElement): HTMLDivElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

/** The frame's shape: its parts in order, the box's placeholder and whether Send is in it. */
function shape(page: HTMLElement) {
  const frames = page.querySelectorAll('[data-testid="composer-box"]');
  const frame = frames[0];
  return {
    frames: frames.length,
    parts: frame === undefined ? [] : [...frame.querySelectorAll("[data-part]")].map((part) => part.getAttribute("data-part")),
    placeholder: frame?.querySelector("textarea")?.getAttribute("placeholder"),
    options: frame?.querySelector('[data-testid="composer-options"]') != null
  };
}

const graph = (lastInput?: unknown) => (
  <Composer entryId="support" agent="Support" schema={null} lastInput={lastInput} phase={{ kind: "idle" }} busy={false} problem={undefined}
    onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} messageAgent
    onRunSettings={() => undefined} onRunMany={() => undefined} />
);

describe("one composer in Chat and Graph", () => {
  it("draws the same frame, box and Send in both views", () => {
    const chat = shape(mount(<ChatComposer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={() => undefined} />));
    act(() => root?.unmount()); host?.remove();
    const inGraph = shape(mount(graph()));
    expect(chat).toEqual({ frames: 1, parts: ["field", "foot", "send"], placeholder: "Message Support", options: false });
    expect(inGraph).toEqual({ ...chat, options: true });
  });

  it("keeps Graph's choices behind one Options button, before and after a turn", () => {
    for (const lastInput of [undefined, "Where is my order 1042?"]) {
      const page = mount(graph(lastInput));
      const panel = page.querySelector<HTMLElement>('[data-testid="composer-options-panel"]')!;
      expect(panel.hidden, "the choices are out of sight until Options").toBe(true);
      act(() => page.querySelector<HTMLButtonElement>('[data-testid="composer-options"]')!.click());
      expect(panel.hidden).toBe(false);
      expect(["input-mode", "run-many-open", "run-settings-open"].every((id) => panel.querySelector(`[data-testid="${id}"]`) !== null), `every choice in Options (${String(lastInput)})`).toBe(true);
      act(() => root?.unmount()); host?.remove();
    }
  });

  it("puts Graph's choices between Options and Send in Tab order, and Escape closes them back to Options", () => {
    const page = mount(graph());
    const button = page.querySelector<HTMLButtonElement>('[data-testid="composer-options"]')!;
    act(() => button.click());
    const panel = page.querySelector<HTMLElement>('[data-testid="composer-options-panel"]')!;
    const stops = [...page.querySelectorAll<HTMLElement>("button, a[href], textarea, input, select, [tabindex]")]
      .filter((element) => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled && element.closest("[hidden]") === null);
    const first = stops.findIndex((element) => panel.contains(element));
    const last = stops.length - 1 - [...stops].reverse().findIndex((element: HTMLElement) => panel.contains(element));
    expect(stops[first - 1], "Shift+Tab from the first choice goes back to Options").toBe(button);
    expect(stops[last + 1]?.dataset["testid"], "Tab from the last choice goes on to Send").toBe("run-submit");
    expect(document.activeElement).toBe(stops[first]);
    act(() => { stops[first]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(panel.hidden, "Escape closes the choices").toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement, "and the focus is back on Options").toBe(button);
  });
});
