// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ThreadsRail } from "./ThreadsRail.js";

vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = { api: {}, subscribeIdentity: () => () => undefined };
  return { useConnection: () => ({ connection, epoch: 0, gate: { kind: "checking" } }) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function pressBackslash() {
  const event = new KeyboardEvent("keydown", { key: "\\", bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  return event;
}

it("keeps the conversations shortcut from toggling the rail while focus is in a modal", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const key = "omega-studio-threads-rail";
  const previous = localStorage.getItem(key);
  localStorage.setItem(key, "closed");
  const railOpen = () => host.querySelector('[data-testid="threads-rail"]')?.getAttribute("data-open");
  const noop = () => undefined;
  try {
    await act(async () => { root.render(<>
      <ThreadsRail entryId="entry" currentThreadId={undefined} currentRunId={undefined} refresh="" stateless={false}
        navigate={noop} onChange={noop} />
      <aside role="dialog" aria-modal="true" aria-label="Compare checkpoints across runs">
        <button type="button" autoFocus>Close</button>
      </aside>
    </>); });
    const close = host.querySelector('[role="dialog"] button');
    expect(close).not.toBeNull();
    expect(document.activeElement).toBe(close);
    expect(railOpen()).toBe("false");

    const modalKey = await pressBackslash();
    expect(railOpen()).toBe("false");
    expect(modalKey.defaultPrevented).toBe(false);

    // A non-modal drawer still shares the workspace shortcut, even with focus inside it.
    close!.closest('[role="dialog"]')!.removeAttribute("aria-modal");
    expect((await pressBackslash()).defaultPrevented).toBe(true);
    expect(railOpen()).toBe("true");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("keeps the conversations shortcut from hiding a shown modal while focus is outside it", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const key = "omega-studio-threads-rail";
  const previous = localStorage.getItem(key);
  localStorage.setItem(key, "closed");
  const railOpen = () => host.querySelector('[data-testid="threads-rail"]')?.getAttribute("data-open");
  const noop = () => undefined;
  try {
    await act(async () => { root.render(<>
      <ThreadsRail entryId="entry" currentThreadId={undefined} currentRunId={undefined} refresh="" stateless={false}
        navigate={noop} onChange={noop} />
      <aside role="dialog" aria-modal="true" aria-label="Compare checkpoints across runs"><button type="button">Close</button></aside>
    </>); });
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    vi.spyOn(dialog, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    expect((await pressBackslash()).defaultPrevented).toBe(false);
    expect(railOpen()).toBe("false");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});
