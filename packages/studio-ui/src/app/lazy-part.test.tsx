// @vitest-environment jsdom
// A part of the page whose file does not come: one sentence with Reload in its place, the rest of the page untouched, and
// the words of the message box over the reload. And no part of the page goes without it.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, type ReactElement, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lazyPart } from "./lazy-part.js";
import { reloadKeepingText, restoreText } from "./reload-keeping-text.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Part = ({ name }: { readonly name: string }) => <b>{name}</b>;
let host: HTMLDivElement, root: Root, page: string;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML =
    '<script id="studio-module" type="text/plain" src="/assets/main-old.js"></script><div id="host"></div>';
  host = document.querySelector("#host")!;
  root = createRoot(host);
  page = '<script id="studio-module" src="/assets/main-old.js"></script>';
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(page)),
  );
});
afterEach(() => {
  act(() => root.unmount());
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const show = async (part: ReactElement) => {
  await act(async () => {
    root.render(
      <>
        <p>the rest</p>
        <Suspense fallback={null}>{part}</Suspense>
      </>,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_100);
  });
};

it("is tried once more, and shown when it comes then", async () => {
  const load = vi.fn(async (again: boolean) => {
    if (!again) throw new TypeError("Failed to fetch dynamically imported module");
    return Part;
  });
  const Lazy = lazyPart("The list", load);
  await show(<Lazy name="here" />);
  expect(host.innerHTML).toBe("<p>the rest</p><b>here</b>");
  expect(load.mock.calls).toEqual([[false], [true]]);
});

it("leaves one sentence with Reload in its place, and the rest of the page", async () => {
  const Lazy = lazyPart<{ name: string }>("The list", () => Promise.reject(new Error("gone")));
  await show(<Lazy name="here" />);
  expect(host.textContent).toBe("the restThe list did not load. Reload");
});

it("says that Studio was updated when the server gives another page now", async () => {
  page = '<script id="studio-module" src="/assets/main-new.js"></script>';
  const Lazy = lazyPart<{ name: string }>("The list", () => Promise.reject(new Error("gone")));
  await show(<Lazy name="here" />);
  expect(host.textContent).toBe("the restStudio was updated. Reload");
});

it("does not take another answer for an update", async () => {
  for (const answer of [
    async () => new Response("a proxy's page"),
    async () => new Response(page, { status: 502 }),
    async () => Promise.reject(new TypeError("Failed to fetch")),
  ]) {
    vi.stubGlobal("fetch", vi.fn(answer));
    const Lazy = lazyPart<{ name: string }>("The list", () => Promise.reject(new Error("gone")));
    await show(<Lazy name="here" />);
    expect(host.textContent).toBe("the restThe list did not load. Reload");
  }
});

it("lies over the page where the part would, and closes as the part does", async () => {
  const close = vi.fn();
  const Lazy = lazyPart<{ close: () => void }>(
    "Share",
    () => Promise.reject(new Error("gone")),
    true,
  );
  await show(<Lazy close={close} />);
  expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Share");
  expect(document.activeElement?.textContent).toBe("Reload");
  act(() => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(close).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("the rest");
});

it("puts the words of the message box back after the reload, once, and never over others", async () => {
  const box = (text: string) => {
    host.innerHTML = '<textarea id="chat-input"></textarea>';
    const field = host.querySelector("textarea")!;
    field.value = text;
    return field;
  };
  box("And the slow lane?");
  location.hash = "#/e/router";
  vi.stubGlobal("location", { hash: location.hash, reload: vi.fn() });
  reloadKeepingText();
  expect(location.reload).toHaveBeenCalledTimes(1);
  host.innerHTML = "";
  restoreText();
  const drawn = box("");
  const heard = vi.fn();
  drawn.addEventListener("input", heard);
  await vi.advanceTimersByTimeAsync(0);
  expect(drawn.value).toBe("And the slow lane?");
  expect(heard).toHaveBeenCalledTimes(1);
  restoreText();
  expect(box("").value).toBe("");
  // Another address, and a box that already holds words, are left alone.
  box("one");
  reloadKeepingText();
  const other = box("typed since");
  restoreText();
  expect(other.value).toBe("typed since");
  box("two");
  reloadKeepingText();
  vi.stubGlobal("location", { hash: "#/e/other", reload: vi.fn() });
  const elsewhere = box("");
  restoreText();
  expect(elsewhere.value).toBe("");
});

it("is how every part of the page is loaded that React's lazy would load", () => {
  // These four show a part of their own, or nothing, when a file does not come.
  const own = [
    "app/lazy-chunk.ts",
    "app/lazy-part.tsx",
    "monitor/MonitorSheet.tsx",
    "runs/RunsSheet.tsx",
    "try-call/try-call-loader.ts",
  ];
  const src = path.join(import.meta.dirname, "..");
  const bare = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/u.test(file) && !/\.test/u.test(file))
    .filter((file) =>
      /(?<![\w.])lazy\(/u.test(
        readFileSync(path.join(src, file), "utf8").replace(/^\s*(?:\/\/|\*).*$/gmu, ""),
      ),
    );
  expect(bare.sort()).toEqual(own);
});
