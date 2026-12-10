// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StudioModelNeed } from "./model-access.js";
import { useModelGate } from "./useModelGate.js";

vi.mock("./AddModelSheet.js", () => { throw new Error("Scripted model sheet chunk failure"); });
vi.mock("../connection/ConnectionProvider.js", () => {
  const need: StudioModelNeed = { entryId: "support", model: "test:model", ready: false, provider: null,
    alternatives: [], setupCommand: null };
  const api = { send: async () => need };
  const connection = { info: { capabilities: ["model-keys"] }, call: (read: (client: typeof api) => unknown) => read(api) };
  return { useConnection: () => ({ connection }) };
});

function Page() {
  const { gate, sheet } = useModelGate();
  return <><button onClick={() => void gate.beforeSend?.({ id: "support", label: "Support" })}>Send</button>{sheet}</>;
}

it("announces why Add a model did not load with focus on Try again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Page />); });
    // Try again comes with the last attempt's failure; the sheet tries the two before it again by itself.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { host.querySelector("button")!.click(); });
      await act(async () => { await vi.dynamicImportSettled(); });
      for (let attempt = 2; attempt <= 3; attempt++) {
        await act(async () => { vi.advanceTimersByTime(2_000); await vi.dynamicImportSettled(); });
      }
    } finally { vi.useRealTimers(); }
    const dialog = host.querySelector('[role="dialog"]')!;
    const retry = dialog.querySelector('[data-testid="chunk-retry"]');
    expect(retry?.textContent).toBe("Try again");
    expect(document.activeElement).toBe(retry);
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Add a model did not load. Try again.");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
