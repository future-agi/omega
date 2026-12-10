// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { EntryRoute } from "../router/routes.js";
import { useRoute } from "../router/useRoute.js";
import { useCompareDeepLink } from "./EntryView.js";
import { RunDrawerHost, useRunDrawer } from "./run-drawer.js";

const chunk = vi.hoisted(() => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
});
vi.mock("../compare/CheckpointCompare.js", async (original) => {
  await chunk.held;
  return original();
});

const baseHash = "#/e/entry?run=run-a";
const pairHash = `${baseHash}&cmp=run-a,a1,run-b,b1`;

function RunPage({ route }: { readonly route: EntryRoute }) {
  const drawers = useRunDrawer(route.runId);
  useCompareDeepLink(route, drawers);
  return <>
    <a href={pairHash}>Comparison link</a>
    <RunDrawerHost control={drawers} entryId={route.entryId} runId={route.runId} threadId={undefined} run={undefined} />
  </>;
}

function Page() {
  const [route] = useRoute();
  return route.kind === "entry" ? <RunPage route={route} /> : null;
}

it("Back dismisses the linked Compare shell before the chunk arrives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  window.history.replaceState({ source: "run-page" }, "", baseHash);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Page />));
    const link = host.querySelector("a")!;
    link.focus();
    await act(async () => {
      const changed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
      link.click();
      await changed;
    });
    const shell = host.querySelector('[role="dialog"][aria-busy="true"]');
    expect(shell?.textContent).toContain("Loading compare checkpoints across runs");
    expect(document.activeElement).toBe(shell?.querySelector("button"));

    await act(async () => {
      const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
      window.history.back();
      await popped;
    });
    expect(window.location.hash).toBe(baseHash);
    expect(window.history.state).toEqual({ source: "run-page" });
    expect(shell?.isConnected, "Back dismisses the loading shell").toBe(false);
    expect(document.activeElement).toBe(link);

    await act(async () => { chunk.release(); await vi.dynamicImportSettled(); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    link.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
  } finally {
    await act(async () => root.unmount());
    chunk.release();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
