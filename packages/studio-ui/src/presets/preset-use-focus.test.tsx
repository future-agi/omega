// @vitest-environment jsdom
// "Use for next run" goes away once it has picked the shown assistant, so focus moves to the shown assistant's heading
// (not the page body); and the Assistants sheet opened from the agent's menu names the agent as the toolbar does.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetOptions } from "@omega/studio-protocol/client";

let chosen: { id: string } | null = null;
vi.mock("./usePresets.js", () => ({
  usePresets: () => ({
    catalog: { protocol: "studio-presets/1", entryId: "support", defaultPresetId: null, presets: [], options },
    chosen, choose: vi.fn(), refused: {}, refuse: vi.fn(), write: vi.fn()
  })
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ gate: undefined, connection: {} }) }));
vi.mock("../add-model/ModelCreditsNote.js", () => ({ ModelCreditsNote: () => null }));

const options: StudioPresetOptions = { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] };
const slow: StudioPreset = {
  id: "slow", entryId: "support", name: "Slow", description: null, incarnation: "slow-1", activeVersion: 1, latestVersion: 1, default: false,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  versions: [{ version: 1, config: { configurable: { model: "slow" } }, createdAt: "2026-01-01T00:00:00Z", note: null, name: "Slow", description: null, entryId: "support" }]
};

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; chosen = null;
});

async function mount(preset: StudioPreset | null, start: { id: string } | null): Promise<HTMLElement> {
  const { PresetDetail } = await import("./PresetDetail.js");
  chosen = start;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = () => root!.render(<PresetDetail entryId="support" entryName="Support" preset={preset} options={options} onEdit={vi.fn()}
    choose={(id) => { chosen = id === null ? null : { id }; render(); }} />);
  await act(async () => { render(); });
  return host;
}

describe("Use for next run", () => {
  it("moves focus to the shown assistant's heading once it has picked a saved assistant", async () => {
    const box = await mount(slow, null);
    const use = box.querySelector<HTMLElement>('[data-testid="preset-use"]')!;
    use.focus();
    await act(async () => { use.click(); });
    expect(box.querySelector('[data-testid="preset-use"]')).toBeNull();
    expect(document.activeElement, "focus should land on the detail heading").toBe(box.querySelector("h3"));
  });

  it("moves focus to the heading once it has picked the graph's own assistant", async () => {
    const box = await mount(null, { id: "slow" });
    const use = box.querySelector<HTMLElement>('[data-testid="preset-use"]')!;
    use.focus();
    await act(async () => { use.click(); });
    expect(box.querySelector('[data-testid="preset-use"]')).toBeNull();
    expect(document.activeElement, "focus should land on the detail heading").toBe(box.querySelector("h3"));
  });
});

describe("the Assistants sheet from the agent's menu", () => {
  it("is given the agent's display name", () => {
    const text = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../app/workspace-actions.tsx"), "utf8");
    expect(text).toMatch(/<LazyPresetSheet entryId=\{entryId\} entryName=\{agent\}/);
  });
});
