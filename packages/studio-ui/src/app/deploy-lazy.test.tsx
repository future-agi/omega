// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DeployTrigger } from "./deploy-menu.js";
import { importChunk } from "./lazy-chunk.js";

const chunk = vi.hoisted(() => {
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_resolve, reject) => { fail = reject; });
  // The automatic attempts that fail before Try again comes.
  return { pending, fail, failing: 0 };
});
vi.mock("./lazy-chunk.js", async (original) => ({
  ...await original<typeof import("./lazy-chunk.js")>(),
  importChunk: vi.fn((retry: boolean, _name: string, load: () => Promise<unknown>) =>
    !retry ? chunk.pending : chunk.failing-- > 0 ? Promise.reject(new Error("fixture chunk failure")) : load())
}));
const connection = {
  api: {}, subscribeIdentity: () => () => undefined,
  info: { capabilities: [], server: { name: "omega dev" }, project: { name: "Example project" } },
  gate: { kind: "ready" }
};
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }), useOptionalConnection: () => ({ connection, epoch: 0 }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps focus in Deploy while its chunk loads, on failure, and after retry", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const dialog = () => host.querySelector('[role="dialog"]');
  const escape = () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  try {
    await act(async () => root.render(<DeployTrigger />));
    const opener = host.querySelector("button")!;
    expect(importChunk).toHaveBeenCalledWith(false, "deploypanel", expect.any(Function));
    expect(dialog()).toBeNull();

    await act(async () => opener.click());
    expect(dialog()?.getAttribute("aria-busy")).toBe("true");
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    await act(async () => { escape(); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);

    await act(async () => opener.click());
    // Try again comes with the last attempt's failure; the panel tries the two before it again by itself.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      chunk.failing = 2;
      await act(async () => chunk.fail(new Error("fixture chunk failure")));
      for (let attempt = 2; attempt <= 3; attempt++) {
        expect(dialog()?.querySelector('[data-testid="chunk-retry"]')).toBeNull();
        expect(dialog()?.contains(document.activeElement)).toBe(true);
        await act(async () => { vi.advanceTimersByTime(2_000); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
      }
    } finally { vi.useRealTimers(); }
    const retry = dialog()?.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
    expect(retry?.textContent).toBe("Try again");
    expect(document.activeElement).toBe(retry);
    await act(async () => { retry!.click(); await vi.dynamicImportSettled(); });
    expect(importChunk).toHaveBeenCalledWith(true, "deploypanel", expect.any(Function));
    expect(dialog()?.textContent).toContain("Deploying is not set up for this project here.");
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    await act(async () => { escape(); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
