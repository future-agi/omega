// @vitest-environment jsdom
// Home's Show chats opens an agent's list on the first click, while the list's code is still to load, and again for another agent.
import { act, useEffect, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RAIL_OPEN_EVENT, requestRailOpen } from "../threads/rail-open.js";
import { HomeHistory } from "./HomeHistory.js";

let load: (() => void) | undefined;
vi.mock("../threads/ThreadsRail.js", async () => {
  await new Promise<void>((resolve) => {
    load = resolve;
  });
  // The real rail starts closed on Home and opens on the page's ask.
  return {
    ThreadsRail: ({ entryId }: { readonly entryId: string }): ReactElement => {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        const ask = () => setOpen(true);
        window.addEventListener(RAIL_OPEN_EVENT, ask);
        return () => window.removeEventListener(RAIL_OPEN_EVENT, ask);
      }, []);
      return <aside data-testid="rail" data-entry={entryId} data-open={open} />;
    },
  };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("opens the list on the first click, before the list's code has loaded, and for the next agent chosen", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (entryId: string, asked: number) =>
    act(async () => {
      root.render(<HomeHistory entryId={entryId} asked={asked} navigate={() => undefined} />);
    });
  const rail = () => host.querySelector<HTMLElement>('[data-testid="rail"]');
  try {
    await show("support", 1);
    // The click itself asks too (HomeScreen.tsx), before anything listens.
    act(() => requestRailOpen());
    await vi.waitFor(() => expect(load).toBeDefined());
    expect(host.textContent).toContain("Loading chats…");
    await act(async () => {
      load!();
    });
    await act(async () => {
      await vi.waitFor(() => expect(rail()).not.toBeNull());
    });
    expect(rail()!.dataset["open"]).toBe("true");
    await show("router", 2);
    expect([rail()!.dataset["entry"], rail()!.dataset["open"]]).toEqual(["router", "true"]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
