// @vitest-environment jsdom
// The message box's Options: its panel comes after the button in the page's order and takes the focus when opened, so Tab
// after opening reaches its choices; its id is the box's own (two boxes on a page do not share one); and with no choices
// in it there is no Options button.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerBox } from "./ComposerBox.js";

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function show(options: React.ReactNode, twice = false): HTMLElement {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const box = <ComposerBox field={<textarea />} actions={<button type="button">Send</button>} options={options} />;
  act(() => root!.render(twice ? <>{box}{box}</> : box));
  return host;
}

describe("the message box's Options", () => {
  it("puts its panel after the button and focuses its first choice when opened", () => {
    const view = show(<button type="button" data-testid="choice">Project</button>);
    const button = view.querySelector<HTMLButtonElement>("[data-testid=composer-options]")!;
    const panel = view.querySelector<HTMLElement>("[data-testid=composer-options-panel]")!;
    expect(button.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING, "panel after the button").toBeTruthy();
    expect(button.getAttribute("aria-controls")).toBe(panel.id);
    act(() => button.click());
    expect(document.activeElement).toBe(view.querySelector("[data-testid=choice]"));
  });
  it("gives each box's panel an id of its own", () => {
    const view = show(<button type="button">Project</button>, true);
    const ids = [...view.querySelectorAll("[data-testid=composer-options-panel]")].map((panel) => panel.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });
  it("shows no Options when there is nothing in it", () => {
    const view = show(<>{false}{null}</>);
    expect(view.querySelector("[data-testid=composer-options]")).toBeNull();
  });
});
