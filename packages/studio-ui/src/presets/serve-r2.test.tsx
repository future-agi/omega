// The settings sheet and the picker behind `omega serve` for a caller who may list and run with presets but not read their details,
// second iteration: a hidden preset is pickable and its row opens a short panel (no dead click), an empty list says it is empty and
// what assistants are for, and once the server refuses a change the controls the caller cannot use are disabled with the reason.
// Deterministic component interactions with mocked serve answers; not browser evidence.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo, type StudioPreset, type StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls, type ControlProps } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";
import { usePresets } from "./usePresets.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "serve-presets", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "sqlite", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const AT = "2026-01-01T00:00:00Z";
type Props = ControlProps & { "data-preset-id"?: string; "aria-pressed"?: boolean; disabled?: boolean; "aria-description"?: string; title?: string };
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
const full = (id: string, entryId: string, name: string): StudioPreset => ({
  id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: false, createdAt: AT, updatedAt: AT,
  versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId }]
});
const reduced = (id: string, entryId: string, name: string) => ({ id, entryId, name }) as unknown as StudioPreset;

const hosts: ActionHost[] = [];
let sequence = 0;
let sent: { ref: unknown } = { ref: undefined };
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Both({ entryId }: { readonly entryId: string }): ReactElement {
  sent = { ref: usePresets(entryId).ref };
  return <><PresetPicker entryId={entryId} /></>;
}

async function mount(make: (entryId: string) => readonly StudioPreset[], view: "picker" | "sheet" = "sheet") {
  const entryId = `serve-r2-${++sequence}`;
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: make(entryId),
    options: { agents: [{ nodeId: "agent", agentId: "agent", model: "m", instructions: "x", tools: [], inline: false }], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  const setDefault = vi.spyOn(connection.api, "setDefaultPreset");
  vi.spyOn(connection.api, "countPresets").mockResolvedValue({ count: 0 });
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [] } as unknown as Awaited<ReturnType<typeof connection.api.entries>>);
  const host = new ActionHost(() => <ConnectionProvider connection={connection}>
    {view === "picker" ? <Both entryId={entryId} /> : <PresetSheet entryId={entryId} close={vi.fn()} />}</ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, entryId, setDefault };
}
const refuse = (setDefault: { mockRejectedValue(value: unknown): unknown }) =>
  setDefault.mockRejectedValue(new StudioClientError(403, "forbidden", "A scoped caller cannot change the entry's default assistant."));

describe("finding 2: a hidden preset the caller may run with", () => {
  it("is listed by name in the picker as a disabled option, and is never chosen or sent", async () => {
    const { host } = await mount((id) => [reduced("p-1", id, "Greeter"), full("p-2", id, "Mine")], "picker");
    const options = controls(host.tree, "preset-option") as ReactElement<Props>[];
    expect(options.map((option) => text(option))).toEqual(expect.arrayContaining(["Greeter · name only"]));
    expect(options.find((option) => text(option).startsWith("Greeter"))!.props.disabled).toBe(true);
    change(host, "preset-picker", "p-1"); await host.settle();
    expect(sent.ref).not.toEqual({ id: "p-1" });
  });

  it("opens a short panel from its row in the sheet: what is hidden, why, who can show it, and no way to run with it", async () => {
    const { host } = await mount((id) => [reduced("p-1", id, "Greeter")]);
    const row = (controls(host.tree, "preset-row-hidden") as ReactElement<Props>[])[0]!;
    expect(row.props.onClick).toBeTypeOf("function");
    click(host, "preset-row-hidden"); await host.settle();
    const panel = text((controls(host.tree, "preset-hidden-panel") as ReactElement<Props>[])[0]!);
    expect(panel).toContain("Greeter");
    expect(panel).toMatch(/only this agent's name/i);
    expect(panel).toMatch(/operator|admin/i);
    expect(panel).not.toMatch(/assistants:read/);
    expect(controls(host.tree, "preset-hidden-use")).toHaveLength(0);
  });
});

describe("finding 3: a list with no assistants", () => {
  it("says none exist in this view, what assistants are for, and how to make one", async () => {
    const { host } = await mount(() => []);
    const note = text((controls(host.tree, "preset-none-visible") as ReactElement<Props>[])[0]!);
    expect(note).toMatch(/no saved agents in your view/i);
    expect(note).toMatch(/instructions|model/i);
    expect(note).not.toMatch(/for your access/i);
    expect(controls(host.tree, "preset-new")).toHaveLength(1);
  });

  it("keeps the 'for your access' wording for a row that does exist but is hidden", async () => {
    const { host } = await mount((id) => [reduced("p-1", id, "Greeter")]);
    expect(controls(host.tree, "preset-none-visible")).toHaveLength(0);
    expect(text((controls(host.tree, "preset-row-hidden") as ReactElement<Props>[])[0]!)).toMatch(/name only/i);
  });
});

describe("finding 4: refused actions are disabled with the reason", () => {
  it("in the sheet, Make default is disabled after the server refuses it, and says why", async () => {
    const { host, setDefault } = await mount((id) => [full("p-1", id, "Mine")]);
    refuse(setDefault);
    click(host, "preset-row", 1); await host.settle();
    click(host, "preset-default"); await host.settle();
    const button = (controls(host.tree, "preset-default") as ReactElement<Props>[])[0]!;
    expect(button.props.disabled).toBe(true);
    expect(button.props["aria-description"] ?? button.props.title ?? "").toMatch(/scoped caller cannot change/i);
    expect(text((controls(host.tree, "preset-problem") as ReactElement<Props>[])[0]!)).toMatch(/nothing was changed/);
  });
});
