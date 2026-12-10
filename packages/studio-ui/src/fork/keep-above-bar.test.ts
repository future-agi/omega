// @vitest-environment jsdom
// The fork form's field in focus stays above its sticky bar: the form is found from any element in it (the nearest
// ancestor whose own child is the bar), and the scroll moves the field just above the bar, keeping its top in view when
// it is taller than the room.
import { afterEach, describe, expect, it, vi } from "vitest";
import { forkStageOf, keepFieldAboveBar, scrollToFit } from "./keep-above-bar.js";

describe("keep the field in focus above the Fork bar", () => {
  it("finds the form whose own child is the bar, past a nested group without one", () => {
    document.body.innerHTML = `<section id="stage"><fieldset class="fork-stage"><textarea id="field"></textarea></fieldset>
      <div class="fork-actions fork-actions-bar" id="bar"></div></section>`;
    const found = forkStageOf(document.getElementById("field")!);
    expect(found?.stage.id).toBe("stage");
    expect(found?.bar.id).toBe("bar");
    document.body.innerHTML = `<div><textarea id="alone"></textarea></div>`;
    expect(forkStageOf(document.getElementById("alone")!)).toBeUndefined();
  });

  it("scrolls by what the bar covers, up for a field above the room, and not at all for one in it", () => {
    expect(scrollToFit({ top: 300, bottom: 400 }, 100, 350)).toBe(50);
    expect(scrollToFit({ top: 50, bottom: 90 }, 100, 350)).toBe(-50);
    expect(scrollToFit({ top: 150, bottom: 300 }, 100, 350)).toBe(0);
  });

  it("keeps the top of a field taller than the room in view", () => {
    expect(scrollToFit({ top: 200, bottom: 700 }, 100, 350)).toBe(100);
  });

  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });

  it("brings the cursor into view inside a code editor whose own scroll box a shorter screen cut, with the editor above the bar", () => {
    // As measured in the History dock at 1440 x 470 (the keyboard up): the editor sits 8 px above the bar, but its own scroll
    // box shrank to 45vh and left the line being edited under its fold, where the bar's top is.
    document.body.innerHTML = `<section id="stage"><div id="outer" style="overflow-y: auto"><div class="cm-editor" id="editor">
      <div class="cm-scroller" id="inner" style="overflow: auto"><div class="cm-content" id="content" tabindex="0"></div></div></div></div>
      <div class="fork-actions fork-actions-bar" id="bar"></div></section>`;
    const at = (id: string, top: number, bottom: number) => {
      const element = document.getElementById(id)!;
      vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ top, bottom, height: bottom - top } as DOMRect);
      let scrollTop = 0;
      Object.defineProperty(element, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
      Object.defineProperty(element, "scrollHeight", { configurable: true, value: 2000 });
      Object.defineProperty(element, "clientHeight", { configurable: true, value: bottom - top });
      return element;
    };
    const outer = at("outer", 109, 470), inner = at("inner", 184.5, 396);
    at("editor", 183.5, 397); at("bar", 405, 470);
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 470 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: null });
    vi.spyOn(document, "getSelection").mockReturnValue({ rangeCount: 1, getRangeAt: () => ({ getClientRects: () => [{ top: 388.5, bottom: 405.5 }] }) } as unknown as Selection);
    document.getElementById("content")!.focus();
    keepFieldAboveBar(document.getElementById("stage")!, document.getElementById("bar")!);
    // The editor scrolls itself so the cursor sits 8 px above its own bottom (396 - 8 = 388); the editor already fits above the bar.
    expect(inner.scrollTop).toBe(17.5);
    expect(outer.scrollTop).toBe(0);
  });
});
