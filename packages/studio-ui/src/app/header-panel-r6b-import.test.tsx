// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DeployAction } from "./DeployAction.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";

const chunks = vi.hoisted(() => {
  function heldChunk() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    return { release, load: async () => { await held; throw new Error("fixture panel chunk failed"); } };
  }
  return { deploy: heldChunk(), schedules: heldChunk() };
});
vi.mock("./DeployPanel.js", () => chunks.deploy.load());
vi.mock("../schedules/SchedulesPanel.js", () => chunks.schedules.load());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
  ["Deploy", DeployAction, chunks.deploy],
  ["Schedules", SchedulesAction, chunks.schedules]
] as const)("%s shows a dismissible panel while its chunk loads and if it fails", async (title, Action, chunk) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const dialog = () => host.querySelector('.sheet-backdrop .sheet[role="dialog"][aria-modal="true"]');
  try {
    await act(async () => { root.render(<Action />); });
    const opener = host.querySelector("button")!;
    opener.focus();
    await act(async () => { opener.click(); });
    expect.soft(dialog(), "loading panel dialog").not.toBeNull();
    expect.soft(dialog()?.getAttribute("aria-busy")).toBe("true");
    expect.soft(dialog()?.querySelector("h2")?.textContent).toBe(title);
    expect.soft(dialog()?.querySelector('[role="status"]')?.textContent).toMatch(/^(Loading |Reading )/);

    await act(async () => { chunk.release(); });
    const failed = dialog();
    expect(failed, "failed panel dialog").not.toBeNull();
    expect(failed?.getAttribute("aria-busy")).toBe("false");
    expect(failed?.querySelector("h2")?.textContent).toBe(title);
    expect(failed?.querySelector('[role="status"]')?.textContent).toMatch(new RegExp(`^${title}( panel)? did not load\\.`));
    const close = failed?.querySelector<HTMLButtonElement>("button");
    // The sheet frames close with a cross named Close (SheetClose), the loading panel with a Close button.
    expect(close?.textContent || close?.getAttribute("aria-label")).toBe("Close");
    await act(async () => { close!.click(); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
