// Choosing which version of a preset the next runs use: the active version by default (sent as { id }, so it keeps
// following activation), or a specific version (sent as { id, version }). A pinned version that is gone falls back to
// the active one and says so. Deterministic component interactions; not browser evidence.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, controls } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";
import { usePresets, type PresetControls } from "./usePresets.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "versions", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const AT = "2026-01-01T00:00:00Z";
const preset = (id: string, name: string, versions: readonly number[], activeVersion: number): StudioPreset => ({
  id, entryId: "", name, description: null, incarnation: `${id}-incarnation`, activeVersion, latestVersion: Math.max(...versions), default: false, createdAt: AT, updatedAt: AT,
  versions: versions.map((version) => ({ version, config: {}, createdAt: AT, note: null, name, description: null, entryId: "" }))
});
const hosts: ActionHost[] = [];
let sequence = 0;
let latest: PresetControls;

function NextRun({ entryId }: { readonly entryId: string }): ReactElement {
  latest = usePresets(entryId);
  return <PresetPicker entryId={entryId} />;
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(presets: readonly StudioPreset[]) {
  const entryId = `versioned-${++sequence}`;
  let catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: presets.map((item) => ({ ...item, entryId })),
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><NextRun entryId={entryId} /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  const setPresets = async (next: readonly StudioPreset[]) => {
    catalog = { ...catalog, presets: next.map((item) => ({ ...item, entryId })) };
    await latest.write(async () => undefined); await host.settle();
  };
  return { host, setPresets };
}
const options = (host: ActionHost) => ((controls(host.tree, "preset-version")[0]?.props.children as ReactElement[] | undefined) ?? []).flat();
const labels = (host: ActionHost) => options(host).map((option) => String((option.props as { children?: unknown }).children));
const support = () => preset("support", "Support", [1, 2, 3], 3);

describe("choosing a preset's version for the next runs", () => {
  it("shows the version choice only for a chosen preset with more than one version", async () => {
    const { host } = await mount([preset("solo", "Solo", [1], 1), support()]);
    expect(controls(host.tree, "preset-version")).toHaveLength(0);
    change(host, "preset-picker", "solo");
    expect(controls(host.tree, "preset-version")).toHaveLength(0);
    change(host, "preset-picker", "support");
    expect(labels(host)).toEqual(["v3 (active)", "v1", "v2"]);
  });

  it("sends { id } for the active version and { id, version } once a version is chosen", async () => {
    const { host } = await mount([support()]);
    change(host, "preset-picker", "support");
    expect(latest.ref).toEqual({ id: "support" });
    change(host, "preset-version", "2");
    expect(latest.ref).toEqual({ id: "support", version: 2 });
    expect(controls(host.tree, "preset-version")[0]!.props.value).toBe("2");
    change(host, "preset-version", "");
    expect(latest.ref).toEqual({ id: "support" });
  });

  it("choosing another preset leaves a pinned version behind", async () => {
    const { host } = await mount([support(), preset("other", "Other", [1, 2], 2)]);
    change(host, "preset-picker", "support"); change(host, "preset-version", "1");
    change(host, "preset-picker", "other");
    expect(latest.ref).toEqual({ id: "other" });
    change(host, "preset-picker", "support");
    expect(latest.ref).toEqual({ id: "support" });
  });

  it("a write here that makes a new version of the pinned preset drops the pin (\"Saved as v4\" is what runs use)", async () => {
    const { host, setPresets } = await mount([support()]);
    change(host, "preset-picker", "support"); change(host, "preset-version", "1");
    expect(latest.ref).toEqual({ id: "support", version: 1 });
    await setPresets([preset("support", "Support", [1, 2, 3, 4], 4)]);
    expect(latest.ref).toEqual({ id: "support" });
  });

  it("a write here that activates another version of the pinned preset drops the pin too", async () => {
    const { host, setPresets } = await mount([support()]);
    change(host, "preset-picker", "support"); change(host, "preset-version", "1");
    await setPresets([preset("support", "Support", [1, 2, 3], 2)]);
    expect(latest.ref).toEqual({ id: "support" });
  });

  it("choosing the same preset again (use this) follows its active version", async () => {
    const { host } = await mount([support()]);
    change(host, "preset-picker", "support"); change(host, "preset-version", "2");
    latest.choose("support"); host.render();
    expect(latest.ref).toEqual({ id: "support" });
  });

  it("pinning the active version follows activation instead of fixing it", async () => {
    const { host } = await mount([support()]);
    change(host, "preset-picker", "support"); change(host, "preset-version", "3");
    expect(latest.ref).toEqual({ id: "support" });
  });

  it("a pinned version that no longer exists falls back to the active one, with one plain line", async () => {
    const { host, setPresets } = await mount([support()]);
    change(host, "preset-picker", "support"); change(host, "preset-version", "2");
    // One region stays mounted, empty, so the line is announced when its text arrives.
    expect(controls(host.tree, "preset-version-gone")).toHaveLength(1);
    expect(controls(host.tree, "preset-version-gone")[0]!.props.children ?? "").toBe("");
    await setPresets([preset("support", "Support", [1, 3], 3)]);
    expect(latest.ref).toEqual({ id: "support" });
    expect(controls(host.tree, "preset-version-gone")).toHaveLength(1);
    expect(JSON.stringify(controls(host.tree, "preset-version-gone")[0]!.props.children)).toContain("Version 2 of Support no longer exists");
  });

  it("a pin cleared on this page never falls back to a version the browser kept from before", async () => {
    // The browser still holds an old pin and refuses to overwrite it: what this page cleared wins over what it kept.
    vi.stubGlobal("window", {
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      localStorage: {
        getItem: (key: string) => key.startsWith("omega-studio-preset-version:") ? "support@2" : null,
        setItem: (key: string) => { if (key.startsWith("omega-studio-preset-version:")) throw new Error("storage refused"); }
      }
    });
    const { host } = await mount([support()]);
    change(host, "preset-picker", "support");
    expect(latest.ref).toEqual({ id: "support" });
    expect(latest.version).toBeNull();
    change(host, "preset-version", "1");
    expect(latest.ref).toEqual({ id: "support", version: 1 });
    change(host, "preset-version", "");
    expect(latest.ref).toEqual({ id: "support" });
    expect(latest.versionGone).toBeUndefined();
  });
});
