// The settings sheet behind `omega serve` with authorization handlers: a caller without assistants:read gets presets
// reduced to { id, entryId, name }; a scoped caller's list is empty or short, and a refused "Use for every new turn" answers
// 403. The sheet shows those rows read-only, says an empty list plainly, and explains a refusal in words. Deterministic
// component interactions with mocked serve answers; not browser evidence.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo, type StudioPreset, type StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, click, controls, type ControlProps } from "./actions.test-helpers.js";
import { PresetSheet } from "./PresetSheet.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "serve-presets", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "sqlite", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const AT = "2026-01-01T00:00:00Z";
type Props = ControlProps & { "data-preset-id"?: string; "aria-pressed"?: boolean };
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
const full = (id: string, entryId: string, name: string): StudioPreset => ({
  id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: false, createdAt: AT, updatedAt: AT,
  versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId }]
});
/** What a caller without assistants:read receives (serve/mounts/preset-read.ts reducedPreset). */
const reduced = (id: string, entryId: string, name: string) => ({ id, entryId, name }) as unknown as StudioPreset;

const hosts: ActionHost[] = [];
let sequence = 0;
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(make: (entryId: string) => readonly StudioPreset[]) {
  const entryId = `serve-entry-${++sequence}`;
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: make(entryId),
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  const setDefault = vi.spyOn(connection.api, "setDefaultPreset");
  const search = vi.spyOn(connection.api, "searchPresets");
  vi.spyOn(connection.api, "countPresets").mockResolvedValue({ count: 2 });
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [] } as unknown as Awaited<ReturnType<typeof connection.api.entries>>);
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><PresetSheet entryId={entryId} close={vi.fn()} /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, entryId, setDefault, search };
}

describe("the settings sheet for a caller whose presets are reduced", () => {
  it("shows a reduced preset as a read-only row: name and one line, no button, and no broken detail", async () => {
    const { host } = await mount((entryId) => [reduced("p-1", entryId, "Greeter"), full("p-2", entryId, "Mine")]);
    const hidden = controls(host.tree, "preset-row-hidden") as ReactElement<Props>[];
    expect(hidden).toHaveLength(1);
    expect(text(hidden[0]!)).toContain("Greeter");
    expect(text(hidden[0]!)).toMatch(/name only/i);
    expect(hidden[0]!.props.onClick).toBeTypeOf("function");
    // The row it hid is not offered as a choice, and the sheet still draws (no "vundefined", no thrown render).
    const names = (controls(host.tree, "preset-row") as ReactElement<Props>[]).map((row) => text(row));
    expect(names.some((name) => name.includes("Mine"))).toBe(true);
    expect(names.some((name) => name.includes("Greeter") || name.includes("undefined"))).toBe(false);
  });

  it("draws the sheet when every preset is reduced", async () => {
    const { host } = await mount((entryId) => [reduced("p-1", entryId, "Greeter"), reduced("p-2", entryId, "Waiter")]);
    expect(controls(host.tree, "preset-row-hidden")).toHaveLength(2);
    expect(controls(host.tree, "preset-as-written")).toHaveLength(1);
  });

  it("says plainly that no settings exist in the caller's view", async () => {
    const { host } = await mount(() => []);
    const note = controls(host.tree, "preset-none-visible") as ReactElement<Props>[];
    expect(note).toHaveLength(1);
    expect(text(note[0]!)).toMatch(/no saved agents in your view/i);
  });

  it("explains a 403 on 'Use for every new turn' in words and keeps the setting as it was", async () => {
    const { host, setDefault } = await mount((entryId) => [full("p-1", entryId, "Mine")]);
    setDefault.mockRejectedValue(new StudioClientError(403, "forbidden", "No default change."));
    click(host, "preset-row", 1);
    click(host, "preset-default");
    await host.settle();
    const problem = controls(host.tree, "preset-problem") as ReactElement<Props>[];
    expect(problem).toHaveLength(1);
    expect(text(problem[0]!)).toContain("operator's permission");
    expect(text(problem[0]!)).toContain("No default change.");
    expect(text(problem[0]!)).toContain("nothing was changed");
    const detail = controls(host.tree, "preset-detail") as ReactElement<Props>[];
    expect(text(detail[0]!)).not.toContain("· default");
  });

  it("lists a reduced search match by name with no version, no date and no Use button", async () => {
    const { host, entryId, search } = await mount((id) => [full("p-1", id, "Mine")]);
    search.mockResolvedValue({ presets: [reduced("p-9", entryId, "Greeter"), full("p-1", entryId, "Mine")], total: 2 });
    const form = controls(host.tree, "preset-search")[0] as ReactElement<Props & { onSubmit?: (event: { preventDefault: () => void }) => void }>;
    form.props.onSubmit!({ preventDefault: vi.fn() });
    host.render();
    await host.settle();
    const rows = controls(host.tree, "preset-search-row") as ReactElement<Props>[];
    expect(rows).toHaveLength(2);
    expect(text(rows[0]!)).toMatch(/Greeter.*name only/);
    expect(text(rows[0]!)).not.toMatch(/undefined|NaN|v0/);
    expect(text(rows[0]!)).not.toContain("Use");
    expect(text(rows[1]!)).toContain("Use");
  });
});
