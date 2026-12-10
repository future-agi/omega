// @vitest-environment jsdom
// The phone Run settings sheet is a dialog-like layer: closing it with Done or Escape gives focus back to the summary row that opened
// it (not the page body), and the dimmed backdrop behind it is a real element a tap on closes it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./usePresets.js", () => ({ usePresets: () => ({ catalog: undefined, chosen: null, version: null }) }));
vi.mock("./useModelChoice.js", () => ({ useModelChoice: () => ({ chosen: undefined, models: [], choose: vi.fn() }) }));
vi.mock("./PresetPicker.js", () => ({ PresetPicker: () => <select data-testid="preset-picker"><option>Support</option></select> }));
vi.mock("./ModelPicker.js", () => ({ ModelPicker: () => <div>Model</div> }));
vi.mock("../projects/ChatProject.js", () => ({ ChatProject: () => <div>Project</div> }));

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

async function mount(): Promise<HTMLElement> {
  const { RunSettingsBar } = await import("./RunSettingsBar.js");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />); });
  return host;
}
const get = (box: HTMLElement, id: string) => box.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const isOpen = (box: HTMLElement) => get(box, "run-settings-bar")!.classList.contains("run-settings-open");

describe("the phone Run settings sheet", () => {
  it("Done closes it and gives focus back to the summary row", async () => {
    const box = await mount();
    const summary = get(box, "run-settings-summary")!;
    summary.focus();
    await act(async () => { summary.click(); });
    expect(isOpen(box)).toBe(true);
    const done = get(box, "run-settings-close")!;
    done.focus();
    await act(async () => { done.click(); });
    expect(isOpen(box)).toBe(false);
    expect(document.activeElement).toBe(summary);
  });

  it("Escape inside the sheet closes it and gives focus back to the summary row", async () => {
    const box = await mount();
    const summary = get(box, "run-settings-summary")!;
    await act(async () => { summary.click(); });
    const select = get(box, "preset-picker")!;
    select.focus();
    await act(async () => { select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(isOpen(box)).toBe(false);
    expect(document.activeElement).toBe(summary);
  });

  it("a tap on the backdrop closes it; the backdrop shows only while the sheet is open", async () => {
    const box = await mount();
    expect(get(box, "run-settings-backdrop")).toBeNull();
    await act(async () => { get(box, "run-settings-summary")!.click(); });
    const backdrop = get(box, "run-settings-backdrop");
    expect(backdrop).not.toBeNull();
    await act(async () => { backdrop!.click(); });
    expect(isOpen(box)).toBe(false);
    expect(get(box, "run-settings-backdrop")).toBeNull();
    expect(document.activeElement).toBe(get(box, "run-settings-summary"));
  });
});
