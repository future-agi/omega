// The run bar's preset picker for a LangGraph bridge entry with no context schema, no changeable agent and no node
// fields: it is shown (the entry takes configurable), and a setting saved from its sheet is what the next run sends.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls, type ControlProps } from "./actions.test-helpers.js";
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
  project: { name: "bridge-project", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const bridge: StudioPresetOptions = { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] };
const native: StudioPresetOptions = { agents: [], contextSchema: null, nodes: [], problems: [] };
const hosts: ActionHost[] = [];
let sequence = 0;
let sent: { ref: unknown } = { ref: undefined };

function NextRun({ entryId }: { readonly entryId: string }): ReactElement {
  // What EntryView and Chat send as the next run's preset (`preset: presets.ref`).
  sent = { ref: usePresets(entryId).ref };
  return <PresetPicker entryId={entryId} />;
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

async function mount(options: StudioPresetOptions) {
  const entryId = `bridge-entry-${++sequence}`;
  let catalog: StudioPresetCatalog = { protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [], options };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  const createPreset = vi.spyOn(connection.api, "createPreset").mockImplementation(async (...[id, request]: Parameters<StudioClient["createPreset"]>) => {
    const preset: StudioPreset = {
      id: "graph-settings", entryId: id, name: request.name ?? id, description: null, incarnation: "graph-settings-incarnation", activeVersion: 1, latestVersion: 1, default: false,
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
      versions: [{ version: 1, config: structuredClone(request.config), createdAt: "2026-01-01T00:00:00Z", note: null, name: request.name ?? id, description: null, entryId: id }]
    };
    catalog = { ...catalog, presets: [...catalog.presets, preset] };
    return preset;
  });
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><NextRun entryId={entryId} /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, createPreset, entryId };
}

describe("preset picker on a LangGraph bridge entry without a context schema", () => {
  it("is shown with its Presets sheet, while the same native entry still shows nothing", async () => {
    const { host } = await mount(bridge);
    expect(controls(host.tree, "preset-picker-wrap")).toHaveLength(1);
    expect(controls(host.tree, "presets-open")).toHaveLength(1);
    const { host: other } = await mount(native);
    expect(controls(other.tree, "preset-picker-wrap")).toHaveLength(0);
  });

  it("a setting saved with configurable values is chosen and is what the next run sends", async () => {
    const { host, createPreset, entryId } = await mount(bridge);
    expect(sent.ref).toBeNull();
    // The sheet is a separate chunk (preset-sheet-loader.tsx): it opens once its import is in.
    await vi.dynamicImportSettled();
    click(host, "presets-open"); await host.settle();
    click(host, "preset-new"); await host.settle();
    change(host, "preset-name", "Large model");
    change(host, "preset-configurable", '{"model":"large","user_id":"demo"}');
    const form = controls(host.tree, "preset-editor")[0] as ReactElement<ControlProps & { onSubmit: (event: { preventDefault: () => void }) => void }>;
    form.props.onSubmit({ preventDefault: vi.fn() }); await host.settle();
    expect(createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Large model", config: { configurable: { model: "large", user_id: "demo" } } });
    expect(controls(host.tree, "preset-picker")[0]?.props.value).toBe("graph-settings");
    expect(sent.ref).toEqual({ id: "graph-settings" });
  });
});
