// @vitest-environment jsdom
// Deterministic fixtures only: below 1024 px the run record takes the story's place, so the ⋯ that opened it is inside
// the hidden story pane when it closes. Focus goes back to that ⋯ once the story shows again (restoreFocus, which the
// page calls when it shows the story), not to the header's Story / Map switch. A hidden element takes no focus, as in
// the browser.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { register, release } from "./modal-stack.js";
import { useRunDrawer, type RunDrawerControl } from "./run-drawer.js";

let root: Root, host: HTMLDivElement, pane: HTMLDivElement, opener: HTMLButtonElement;
let control: RunDrawerControl | undefined;
function Probe() {
  const drawers = useRunDrawer("run");
  useEffect(() => { control = drawers; });
  return null;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pane = document.createElement("div");
  opener = document.createElement("button"); opener.textContent = "⋯";
  const realFocus = opener.focus.bind(opener);
  opener.focus = (options?: FocusOptions) => { if (opener.closest("[hidden]") === null) realFocus(options); };
  pane.append(opener); document.body.append(pane);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); pane.remove(); control = undefined; vi.unstubAllGlobals(); });

describe("focus back to a hidden opener", () => {
  it("gives focus back to the ⋯ once its pane shows again", async () => {
    await act(async () => root.render(<Probe />));
    opener.focus();
    await act(async () => control!.openDrawer("audit"));
    pane.hidden = true;
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => control!.close());
    expect(document.activeElement).not.toBe(opener);
    pane.hidden = false;
    expect(control!.restoreFocus?.()).toBe(true);
    expect(document.activeElement).toBe(opener);
    // Once given back, there is nothing left to give.
    expect(control!.restoreFocus?.()).toBe(false);
  });

  it("waits while a sheet is open over the page, and gives it back once the sheet is closed", async () => {
    await act(async () => root.render(<Probe />));
    opener.focus();
    await act(async () => control!.openDrawer("audit"));
    pane.hidden = true;
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => control!.close());
    const sheet = document.body.appendChild(document.createElement("div"));
    sheet.getClientRects = () => ({ length: 1 }) as unknown as DOMRectList;
    register(sheet, null);
    pane.hidden = false;
    expect(control!.restoreFocus?.()).toBe(false);
    expect(document.activeElement).not.toBe(opener);
    release(sheet);
    sheet.remove();
    expect(control!.restoreFocus?.()).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it("has nothing to give back when the opener was shown at close", async () => {
    await act(async () => root.render(<Probe />));
    opener.focus();
    await act(async () => control!.openDrawer("audit"));
    await act(async () => control!.close());
    expect(document.activeElement).toBe(opener);
    expect(control!.restoreFocus?.()).toBe(false);
  });

  it("gives nothing back after Esc from a text box (keepFocus)", async () => {
    await act(async () => root.render(<Probe />));
    opener.focus();
    await act(async () => control!.openDrawer("audit"));
    pane.hidden = true;
    await act(async () => control!.close(true));
    pane.hidden = false;
    expect(control!.restoreFocus?.()).toBe(false);
  });
});
