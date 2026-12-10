// The assistant picker (LangGraph Studio's assistant dropdown): the graph's own assistant is listed first and says it is the
// default while no setting is; "Make default" sets the entry's default and the picker and the next run follow at once;
// the graph's own assistant has no delete control; a refusal is shown in words; a run that chose nothing uses the default.
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo, type StudioPreset, type StudioPresetCatalog, type StudioPresetOptions } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";
import { usePresets } from "./usePresets.js";

// The test host expands components itself and cannot suspend: stand the lazy wrapper in with the real sheet.
vi.mock("./LazyPresetSheet.js", async () => ({ LazyPresetSheet: (await import("./PresetSheet.js")).PresetSheet }));

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
// The sheet is drawn on the page body in a browser; here it stays in the tree the test reads.
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"],
  server: { name: "omega dev", version: "test" },
  project: { name: "assistants", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const options: StudioPresetOptions = { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] };
const hosts: ActionHost[] = [];
let sequence = 0;
let sent: { ref: unknown } = { ref: undefined };

function NextRun({ entryId }: { readonly entryId: string }): ReactElement {
  sent = { ref: usePresets(entryId).ref };
  return <PresetPicker entryId={entryId} />;
}

function preset(entryId: string, id: string, name: string, isDefault: boolean): StudioPreset {
  return {
    id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: isDefault,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    versions: [{ version: 1, config: { configurable: { model: id } }, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId }]
  };
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.unmount();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount(defaultId: string | null = null) {
  const entryId = `graph-${++sequence}`;
  const fast = preset(entryId, "fast", "Fast", defaultId === "fast");
  const slow = preset(entryId, "slow", "Slow", defaultId === "slow");
  let catalog: StudioPresetCatalog = { protocol: "studio-presets/1", entryId, defaultPresetId: defaultId, presets: [fast, slow], options };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  const setDefault = vi.spyOn(connection.api, "setDefaultPreset").mockImplementation(async (...[id, presetId]: Parameters<typeof connection.api.setDefaultPreset>) => {
    catalog = { ...catalog, defaultPresetId: presetId, presets: catalog.presets.map((item) => ({ ...item, default: item.id === presetId })) };
    return { entryId: id, presetId, version: presetId === null ? null : 1 };
  });
  const deletePreset = vi.spyOn(connection.api, "deletePreset");
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><NextRun entryId={entryId} /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, setDefault, deletePreset, entryId };
}

function text(node: ReactNode): string {
  return Array.isArray(node) ? node.map(text).join("") : typeof node === "string" || typeof node === "number" ? String(node) : "";
}
function labels(host: ActionHost): string[] { return controls(host.tree, "preset-option").map((option) => text(option.props.children)); }

describe("the assistant picker", () => {
  it("lists the graph's own assistant first and labels it the default while no setting is", async () => {
    const { host, entryId } = await mount();
    expect(labels(host)).toEqual([`${entryId}'s own agent · default`, "Fast · v1", "Slow · v1"]);
    expect(controls(host.tree, "preset-picker")[0]?.props.value).toBe("");
  });

  it("moves the default label to the setting that is the entry's default", async () => {
    const { host, entryId } = await mount("slow");
    expect(labels(host)).toEqual([`${entryId}'s own agent`, "Fast · v1", "Slow · v1 · default"]);
    expect(controls(host.tree, "preset-picker")[0]?.props.value).toBe("slow");
  });

  it("Make default calls setDefaultPreset and the picker and the next run follow at once", async () => {
    const { host, setDefault, entryId } = await mount();
    change(host, "preset-picker", "fast"); await host.settle();
    expect(controls(host.tree, "preset-make-default")).toHaveLength(1);
    click(host, "preset-make-default"); await host.settle();
    expect(setDefault).toHaveBeenCalledExactlyOnceWith(entryId, "fast");
    expect(labels(host)).toEqual([`${entryId}'s own agent`, "Fast · v1 · default", "Slow · v1"]);
    expect(controls(host.tree, "preset-make-default")[0]?.props["disabled" as never]).toBe(true);
    expect(sent.ref).toEqual({ id: "fast" });
  });

  it("Make default on the graph's own assistant sets the entry default back to it", async () => {
    const { host, setDefault, entryId } = await mount("slow");
    change(host, "preset-picker", ""); await host.settle();
    click(host, "preset-make-default"); await host.settle();
    expect(setDefault).toHaveBeenCalledExactlyOnceWith(entryId, null);
    expect(labels(host)[0]).toBe(`${entryId}'s own agent · default`);
    expect(sent.ref).toBeNull();
  });

  it("has no delete control on the graph's own assistant, and one on a setting", async () => {
    const { host } = await mount();
    click(host, "presets-open"); await host.settle();
    expect(controls(host.tree, "preset-detail")).toHaveLength(0);
    expect(controls(host.tree, "preset-delete")).toHaveLength(0);
    expect(controls(host.tree, "preset-implicit-note")).toHaveLength(1);
    click(host, "preset-row", 2); await host.settle();
    expect(controls(host.tree, "preset-delete")).toHaveLength(1);
  });

  it("shows a refused default in words", async () => {
    const { host, setDefault } = await mount();
    setDefault.mockRejectedValueOnce(new StudioClientError(403, "invalid_request", "A scoped caller cannot change the entry's default settings."));
    change(host, "preset-picker", "fast"); await host.settle();
    click(host, "preset-make-default"); await host.settle();
    expect(text(controls(host.tree, "preset-default-problem")[0]?.props.children)).toBe("This sign-in cannot change the default agent, because the default is shared by everyone who runs this graph.");
    setDefault.mockRejectedValueOnce(new StudioClientError(404, "preset_not_found", "No preset has the id \"fast\""));
    click(host, "preset-make-default"); await host.settle();
    expect(text(controls(host.tree, "preset-default-problem")[0]?.props.children)).toBe("That agent no longer exists, so it cannot be the default. Pick another one.");
  });

  it("a run that chose nothing uses the entry default", async () => {
    const { host } = await mount("slow");
    expect(sent.ref).toEqual({ id: "slow" });
    await host.settle();
    expect(controls(host.tree, "preset-picker")[0]?.props.value).toBe("slow");
  });
});
