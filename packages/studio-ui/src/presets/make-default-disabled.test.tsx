// "Make default" on the assistant that is already the default is drawn, disabled, and says why in its title; on any other assistant it is
// enabled. Deterministic component interaction with a faked choice; not browser evidence.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));
vi.mock("./LazyPresetSheet.js", async () => {
  const { createElement } = await import("react");
  return { LazyPresetSheet: () => createElement("div") };
});
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));

const AT = "2026-01-01T00:00:00Z";
const preset = (id: string, name: string, isDefault: boolean): StudioPreset => ({
  id, entryId: "support", name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: isDefault,
  createdAt: AT, updatedAt: AT, versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId: "support" }]
});
let host: ActionHost | undefined;
function open(chosenId: string | null, defaultId: string | null, picker: () => ReactElement = () => <PresetPicker entryId="support" entryName="Support" />) {
  const presets = [preset("ada", "Ada", defaultId === "ada"), preset("bo", "Bo", defaultId === "bo")];
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId: "support", defaultPresetId: defaultId, presets,
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  fake.controls = {
    catalog, problem: undefined, chosen: presets.find((item) => item.id === chosenId) ?? null, choose: vi.fn(), version: null, versionGone: undefined,
    chooseVersion: vi.fn(), ref: null, write: vi.fn(), hidden: [], refused: undefined
  };
  host = new ActionHost(picker);
}
const button = () => controls(host!.tree, "preset-make-default")[0];
beforeEach(() => { vi.stubGlobal("document", { activeElement: null, body: {} }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Make default in the assistant picker", () => {
  it("is drawn disabled, with a reason in its title, when the chosen assistant is the default", () => {
    open("ada", "ada");
    expect(button(), "a Make default button on the default assistant").toBeDefined();
    expect(button()!.props["disabled" as never]).toBe(true);
    expect(String(button()!.props["title" as never] ?? "").length).toBeGreaterThan(3);
  });
  it("is enabled, with no reason, when the chosen assistant is not the default", () => {
    open("bo", "ada");
    expect(button()).toBeDefined();
    expect(button()!.props["disabled" as never]).toBe(false);
  });
  it("is drawn disabled when the graph's own assistant is chosen and is the default", () => {
    open(null, null);
    expect(button(), "a Make default button on the graph's own assistant while it is the default").toBeDefined();
    expect(button()!.props["disabled" as never]).toBe(true);
  });
});
