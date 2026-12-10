// One answer to "which assistant do new runs use": the toolbar and the Assistants dialog read the same pick (the person's own
// choice in this browser, else the entry's default), and when the pick differs from the default both say so. Clicking an
// assistant in the dialog's list only shows it; "Use for next run" is what changes the next run's assistant.
import type { ReactElement, ReactNode } from "react";
import { isValidElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";
import { usePresets } from "./usePresets.js";

vi.mock("./LazyPresetSheet.js", async () => ({ LazyPresetSheet: (await import("./PresetSheet.js")).PresetSheet }));
vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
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
  return <PresetPicker entryId={entryId} entryName="Support" />;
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
  vi.stubGlobal("document", { activeElement: null, body: {} });
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.unmount();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount() {
  const entryId = `graph-${++sequence}`;
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: "friendly",
    presets: [preset(entryId, "friendly", "Friendly", true), preset(entryId, "slow", "Slow", false)], options
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><NextRun entryId={entryId} /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, entryId };
}

/** Every text in the tree that says which assistant new runs use. */
function newRunsLines(node: ReactNode, found: string[] = []): string[] {
  if (typeof node === "string") { if (node.startsWith("New runs use")) found.push(node); return found; }
  if (Array.isArray(node)) { for (const child of node) newRunsLines(child as ReactNode, found); return found; }
  if (isValidElement<{ children?: ReactNode }>(node)) newRunsLines(node.props.children, found);
  return found;
}

describe("the toolbar and the Assistants dialog name the same assistant for new runs", () => {
  it("says the pick and the default when the person picked another assistant than the default", async () => {
    const { host } = await mount();
    change(host, "preset-picker", ""); await host.settle();
    const toolbar = controls(host.tree, "preset-new-runs")[0]?.props.children;
    expect(toolbar).toBe("New runs use Support's own agent (your pick); the default is Friendly");
    click(host, "presets-open"); await host.settle();
    const lines = newRunsLines(controls(host.tree, "preset-sheet")[0]);
    expect(lines.length).toBeGreaterThan(0);
    expect(new Set(lines)).toEqual(new Set([toolbar]));
  });

  it("says only the default when nothing else was picked", async () => {
    const { host } = await mount();
    expect(controls(host.tree, "preset-new-runs")[0]?.props.children).toBe("New runs use Friendly");
  });

  it("clicking an assistant in the dialog's list shows it without changing the next run; Use for next run does", async () => {
    const { host } = await mount();
    change(host, "preset-picker", ""); await host.settle();
    click(host, "presets-open"); await host.settle();
    const rows = controls(host.tree, "preset-row");
    const slow = rows.findIndex((row) => row.props["data-preset-id" as never] === "slow");
    click(host, "preset-row", slow); await host.settle();
    expect(controls(host.tree, "preset-detail")[0]?.props["data-preset-id" as never]).toBe("slow");
    expect(sent.ref).toBeNull();
    expect(controls(host.tree, "preset-picker")[0]?.props.value).toBe("");
    click(host, "preset-use"); await host.settle();
    expect(sent.ref).toEqual({ id: "slow" });
    expect(controls(host.tree, "preset-picker")[0]?.props.value).toBe("slow");
    expect(controls(host.tree, "preset-use")).toHaveLength(0);
  });
});
