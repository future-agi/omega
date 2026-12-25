// @vitest-environment jsdom
// Monitor's sheet is its own file. While the file is on its way the sheet's frame says so; when it does not load, the frame says
// that and why, tries again by itself, and then offers Try again beside Close, which takes the frame away.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const file = vi.hoisted(() => ({ away: true, asked: 0 }));
vi.mock("./MonitorSheet.js", () => ({
  get MonitorSheet() {
    file.asked += 1;
    if (file.away) throw new Error("The file did not arrive.");
    return () => <div data-testid="monitor-sheet">Runs per day</div>;
  },
}));

it("says that it did not load, and opens with Try again once the file is there", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const { MonitorSheet } = await import("./monitor-chunk.js");
  expect(file.asked, "not asked for before Monitor opens").toBe(0);
  const host = document.body.appendChild(document.createElement("div")),
    root = createRoot(host),
    close = vi.fn();
  const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const line = () => host.querySelector('[role="status"]')?.textContent;
  try {
    act(() => root.render(<MonitorSheet close={close} />));
    const frame = host.querySelector('[role="dialog"]')!;
    expect(document.getElementById(frame.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Monitor",
    );
    expect(line()).toBe("Loading Monitor…");
    await settle();
    expect(line()).toBe("Monitor did not load.");
    expect(host.textContent).toContain("Attempt 1 of 3. Trying again…");
    await settle(2_000);
    await settle(2_000);
    expect(line()).toBe("Monitor did not load. Try again.");
    host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    expect(close).toHaveBeenCalledTimes(1);

    file.away = false;
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]')!.click());
    await settle();
    expect(host.querySelector('[data-testid="monitor-sheet"]')?.textContent).toBe("Runs per day");
    expect(line()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
