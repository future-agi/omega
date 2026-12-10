import { type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioPreset, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ActionHost, controls, type ControlProps } from "./actions.test-helpers.js";
import { PresetDetail } from "./PresetDetail.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./usePresets.js", () => ({ usePresets: () => ({ write, choose }) }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { call } }) }));

type PresetApi = Pick<StudioClient, "activatePresetVersion" | "createPreset" | "createPresetVersion" | "deletePreset" | "setDefaultPreset" | "presetDiff">;
function unexpected(): never { throw new Error("Inspection must not call the preset API"); }
const api: PresetApi = {
  activatePresetVersion: vi.fn(unexpected), createPreset: vi.fn(unexpected), createPresetVersion: vi.fn(unexpected),
  deletePreset: vi.fn(unexpected), setDefaultPreset: vi.fn(unexpected), presetDiff: vi.fn(unexpected)
};
const write = vi.fn((action: (client: PresetApi) => Promise<unknown>) => action(api));
const call = vi.fn((action: (client: PresetApi) => Promise<unknown>) => action(api));
const choose = vi.fn(), onEdit = vi.fn();
const instructions = "Keep every instruction intact. ".repeat(300) + "Instruction end.";
const contextText = "Keep all saved context. ".repeat(300) + "Context end.";
const preset: StudioPreset = {
  id: "setting", entryId: "entry", name: "Support", description: null, incarnation: "setting-incarnation", activeVersion: 2, latestVersion: 2,
  default: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
  versions: [
    { version: 1, createdAt: "2026-01-01T00:00:00Z", note: "Original configuration", name: "Support", description: null, entryId: "entry", config: {
      model: "saved-model", instructions, tools: ["lookup"], metadata: { purpose: "support" },
      context: { details: { text: contextText, attempts: 0, enabled: false, note: null } }, nodes: { support: { tone: "warm" } }
    } },
    { version: 2, createdAt: "2026-01-02T00:00:00Z", note: "Current configuration", name: "Support", description: null, entryId: "entry", config: {
      model: "active-model", instructions: "Active instructions", context: { details: "Active context" }
    } }
  ]
};
const options: StudioPresetOptions = { agents: [], nodes: [], problems: [], contextSchema: null };
let host: ActionHost | undefined;

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { host?.unmount(); host = undefined; });
function mount(): void {
  host = new ActionHost(() => <PresetDetail entryId="entry" preset={preset} options={options} onEdit={onEdit} />);
}
function version(number: number) { return controls(host!.tree, "preset-version").find((row) => row.props["data-version"] === number)!; }
function disclosure(number: number) {
  return controls(version(number), "preset-config-toggle")[0] as ReactElement<ControlProps & { "aria-expanded"?: boolean }> | undefined;
}
function toggle(number: number): void {
  const button = disclosure(number);
  expect(button?.props.onClick).toBeTypeOf("function");
  button!.props.onClick!(); host!.render();
}
function text(number: number) { return controls(version(number), "preset-config")[0]?.props.children; }

describe("saved preset configuration inspection", () => {
  it("offers a collapsed Saved configuration disclosure on every version including v1", () => {
    mount();
    expect(controls(host!.tree, "preset-config-toggle")).toHaveLength(2);
    for (const number of [1, 2]) {
      expect(disclosure(number)?.props.children).toBe("Saved configuration");
      expect(disclosure(number)?.props["aria-expanded"]).toBe(false);
      expect(controls(version(number), "preset-config")).toHaveLength(0);
    }
  });

  it("shows inactive v1's complete saved configuration without truncating instructions or context", () => {
    mount(); toggle(1);
    expect(text(1)).toBe(JSON.stringify(preset.versions[0]!.config, null, 2));
    expect(text(1)).toContain(instructions);
    expect(text(1)).toContain(contextText);
    expect(disclosure(1)?.props["aria-expanded"]).toBe(true);
    expect(controls(version(2), "preset-config")).toHaveLength(0);
  });

  it("keeps each version's configuration independent and removes collapsed content", () => {
    mount(); toggle(1); toggle(2);
    expect(text(1)).toBe(JSON.stringify(preset.versions[0]!.config, null, 2));
    expect(text(2)).toBe(JSON.stringify(preset.versions[1]!.config, null, 2));
    toggle(1);
    expect(disclosure(1)?.props["aria-expanded"]).toBe(false);
    expect(controls(version(1), "preset-config")).toHaveLength(0);
    expect(text(2)).toBe(JSON.stringify(preset.versions[1]!.config, null, 2));
  });

  it("leaves the active version unchanged and makes no preset write, activation, or client call", () => {
    mount();
    const before = JSON.stringify(preset);
    toggle(1); toggle(2); toggle(1); toggle(2);
    expect(controls(host!.tree, "preset-active")).toHaveLength(1);
    expect(controls(version(2), "preset-active")[0]?.props.children).toBe("Active");
    expect(controls(version(1), "preset-active")).toHaveLength(0);
    // The label; a refusal reason (none here) would follow it as its own element.
    expect((controls(version(1), "preset-activate")[0]?.props.children as unknown[]).filter((child) => child !== false)).toEqual(["Use v", 1]);
    expect(JSON.stringify(preset)).toBe(before);
    expect(write).not.toHaveBeenCalled(); expect(call).not.toHaveBeenCalled(); expect(choose).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
    for (const method of Object.values(api)) expect(method).not.toHaveBeenCalled();
  });
});
