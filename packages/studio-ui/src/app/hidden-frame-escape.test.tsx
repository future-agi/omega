// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "../compare/CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: () => new Promise(() => undefined) }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const LINK = "#/t/thread?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1";

async function press(key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  return event.defaultPrevented;
}

it.each(["hidden", "inert"] as const)("preserves linked Compare when the retained workspace is %s", async (attribute) => {
  const { Drawer } = checkpointCompareDrawer;
  function Workspace({ away }: { away: boolean }) {
    const [open, setOpen] = useState(true);
    return <>
      {away && <button id="reconnect">Reconnect</button>}
      <div className="view" hidden={away && attribute === "hidden"} {...(away && attribute === "inert" ? { inert: "" } : {})}>
        {open && <Drawer entryId="tree" threadId="thread" runId="run-a" run={undefined} focus={undefined} close={() => setOpen(false)} />}
      </div>
    </>;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  const original = window.location.href;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    window.history.replaceState(null, "", LINK);
    await act(async () => { root.render(<Workspace away={false} />); });
    const compare = host.querySelector('[aria-label="Compare checkpoints across runs"]')!;
    expect(document.activeElement).toBe(compare.querySelector('[data-testid="checkpoint-compare-close"]'));
    expect(await press("Tab")).toBe(true);
    expect(document.activeElement).toBe(compare.querySelector('[data-testid="compare-same-thread"]'));

    await act(async () => { root.render(<Workspace away />); });
    const reconnect = host.querySelector<HTMLButtonElement>("#reconnect")!;
    reconnect.focus();
    expect(compare.closest(`[${attribute}]`)).toBe(host.querySelector(".view"));
    expect(await press("Tab")).toBe(false);
    expect(await press("Escape")).toBe(false);
    expect(document.activeElement).toBe(reconnect);
    expect(compare.isConnected).toBe(true);
    expect(window.location.hash).toBe(LINK);

    await act(async () => { root.render(<Workspace away={false} />); });
    expect(await press("Escape")).toBe(true);
    expect(compare.isConnected).toBe(false);
    expect(window.location.hash).toBe("#/t/thread?run=run-a");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    window.history.replaceState(null, "", original);
    rects.mockRestore();
    vi.unstubAllGlobals();
  }
});
