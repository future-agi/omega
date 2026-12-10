// @vitest-environment jsdom
// A conversation's ⋯ menu in a short list (Home's 166 px list on a phone) is placed in the window at fixed coordinates from its
// ⋯, whole and inside the window's edges, not cut to the list's scroll box; it follows its ⋯ when the list scrolls. Deterministic
// jsdom: the boxes are stubbed, threads.css read as text.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu } from "./Menu.js";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
});

const box = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

describe("a ⋯ menu in a short list", () => {
  it("is placed whole in the window from its ⋯, not cut to the list, and follows the ⋯ on scroll", () => {
    Object.assign(window, { innerWidth: 390, innerHeight: 844 });
    let anchorTop = 300;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "more") return box(330, anchorTop, 44, 44);
      if (this.classList.contains("rail-body")) return box(0, 250, 390, 166);
      return box(0, 0, 220, 232);
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(220);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(232);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(230);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(230);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const back = createRef<HTMLButtonElement>();
    act(() => root!.render(
      <div className="rail-body">
        <div className="thread-menu-wrap">
          <button ref={back} type="button" data-testid="more">⋯</button>
          <Menu back={back} close={() => undefined} items={[
            { label: "Rename", testId: "rename", act: () => undefined },
            { label: "Delete…", testId: "delete", refused: "Your role can't delete conversations", act: () => undefined }
          ]} />
        </div>
      </div>
    ));
    const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
    expect({ top: menu.style.top, left: menu.style.left, maxHeight: menu.style.maxHeight }).toEqual({ top: "346px", left: "154px", maxHeight: "" });
    anchorTop = 200;
    act(() => { host!.querySelector(".rail-body")!.dispatchEvent(new Event("scroll")); });
    expect(menu.style.top).toBe("246px");
  });

  it("is drawn at fixed coordinates, so no scroll box clips it", () => {
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "threads.css"), "utf8");
    const rule = /\n\.menu \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/position: fixed;/);
  });
});
