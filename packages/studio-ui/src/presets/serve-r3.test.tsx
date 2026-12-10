// An assistant the caller sees by name only (omega serve, no read permission on assistants) cannot be run with: the server
// answers a run with it as it answers an unknown one. The sheet offers no Use action on its row and says why, the picker
// lists it disabled, a stored choice that points at it is dropped, and no run request carries its id. One noun,
// "assistant", in what the sheet, picker, empty state and run line say. Deterministic component interactions with mocked
// serve answers; not browser evidence.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { RunLineView } from "../story/RunLineView.js";
import type { RunLine } from "../story/run-line.js";
import { ActionHost, click, controls, type ControlProps } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";
import { usePresets, type PresetControls } from "./usePresets.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "serve-r3", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "sqlite", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const AT = "2026-01-01T00:00:00Z";
type Props = ControlProps & { "aria-label"?: string; title?: string; "aria-pressed"?: boolean };
const full = (id: string, entryId: string, name: string): StudioPreset => ({
  id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: false, createdAt: AT, updatedAt: AT,
  versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId }]
});
const reduced = (id: string, entryId: string, name: string) => ({ id, entryId, name }) as unknown as StudioPreset;

/** Everything a person can read or hear from a tree: its text, aria-labels and titles. */
function words(node: ReactNode): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(words);
  if (!isValidElement<Props>(node)) return [];
  const own = [node.props["aria-label"], node.props.title].filter((item): item is string => typeof item === "string");
  return [...own, ...words(node.props.children)];
}
const sayings = (node: ReactNode): string => words(node).join("\n");

const hosts: ActionHost[] = [];
let sequence = 0;
let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const line = { status: "succeeded", word: "Done", parts: [] } as unknown as RunLine;

async function mount(make: (entryId: string) => readonly StudioPreset[], stored?: string) {
  const entryId = `r3-entry-${++sequence}`;
  if (stored !== undefined) storage.set(`omega-studio-preset:${entryId}`, stored);
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: make(entryId),
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  vi.spyOn(connection.api, "countPresets").mockResolvedValue({ count: 2 });
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [] } as unknown as Awaited<ReturnType<typeof connection.api.entries>>);
  const seen: { controls?: PresetControls } = {};
  function Probe(): null { seen.controls = usePresets(entryId); return null; }
  const host = new ActionHost(() => (
    <ConnectionProvider connection={connection}>
      <Probe />
      <PresetPicker entryId={entryId} ran={{ id: "p-ran", name: "Refund first", version: 2 }} />
      <PresetSheet entryId={entryId} close={vi.fn()} />
      <RunLineView line={line} selected={false} setting="Refund first v2" />
    </ConnectionProvider>
  ));
  hosts.push(host);
  await host.settle();
  return { host, entryId, seen };
}

describe("an assistant the caller sees by name only", () => {
  it("has no Use action on its row, and says why in plain words", async () => {
    const { host } = await mount((entryId) => [reduced("h-1", entryId, "Greeter"), full("p-1", entryId, "Mine")]);
    click(host, "preset-row-hidden");
    expect(controls(host.tree, "preset-hidden-panel")).toHaveLength(1);
    expect(controls(host.tree, "preset-hidden-use")).toHaveLength(0);
    const reason = sayings(controls(host.tree, "preset-hidden-panel")[0]);
    expect(reason).toContain("You can see only this agent's name, so you can't run with it.");
    expect(reason).toContain("The operator or a project admin can give you access to its details.");
    expect(reason).not.toMatch(/Use for the next turns/);
  });

  it("is listed in the picker as a disabled option, name only", async () => {
    const { host } = await mount((entryId) => [reduced("h-1", entryId, "Greeter"), full("p-1", entryId, "Mine")]);
    const options = controls(host.tree, "preset-option");
    const greeter = options.find((option) => sayings(option).includes("Greeter"));
    expect(greeter).toBeDefined();
    expect(sayings(greeter)).toBe("Greeter · name only");
    expect(greeter!.props.disabled).toBe(true);
    const mine = options.find((option) => sayings(option).includes("Mine"));
    expect(mine!.props.disabled).not.toBe(true);
  });

  it("is dropped when it was the stored choice, and no run request carries its id", async () => {
    const { host, seen } = await mount((entryId) => [reduced("h-1", entryId, "Greeter"), full("p-1", entryId, "Mine")], "h-1");
    expect(seen.controls!.chosen).toBeNull();
    expect(seen.controls!.ref).toBeNull();
    const picker = controls(host.tree, "preset-picker")[0]!;
    expect(picker.props.value).toBe("");
    // Choosing it from outside is refused too: the stored choice stays as it was and the request stays free of it.
    seen.controls!.choose("h-1");
    host.render();
    expect(seen.controls!.ref).toBeNull();
    expect(seen.controls!.chosen).toBeNull();
    seen.controls!.choose("p-1");
    host.render();
    expect(seen.controls!.ref).toEqual({ id: "p-1" });
  });

  it("is not offered by the search either: no Use on a name-only match", async () => {
    const { host } = await mount((entryId) => [full("p-1", entryId, "Mine")]);
    expect(controls(host.tree, "preset-search-use")).toHaveLength(0);
  });
});

describe("one noun in what the assistants UI says", () => {
  it("says assistant, with no preset or setting and no raw permission id, in the sheet, picker, empty state and run line", async () => {
    const empty = await mount(() => []);
    const emptyWords = sayings(empty.host.tree);
    expect(emptyWords).toContain("No saved agents in your view.");
    expect(emptyWords).toContain("Create one with New agent below");
    const populated = await mount((entryId) => [reduced("h-1", entryId, "Greeter"), full("p-1", entryId, "Mine")]);
    click(populated.host, "preset-row-hidden");
    for (const said of [emptyWords, sayings(populated.host.tree)]) {
      expect(said).not.toMatch(/\bpresets?\b|\bsettings?\b/i);
      expect(said).not.toMatch(/[a-z]+:(read|create|write)\b/);
    }
    const said = sayings(populated.host.tree);
    expect(said).toContain("Agents");
    expect(said).toContain("New agent");
    expect(said).toContain("New runs use");
    expect(said).toContain("The agent this run used");
    expect(said.replace(/\n/g, "")).toContain("Refund first v2");
  });
});
