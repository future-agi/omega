// The assistant choice in the chat bar and the Graph view's composer: a visible "Assistant" label, the entry's display name in
// the graph's own assistant ("Support's own assistant"), one name ("Assistants") for the sheet wherever it is opened, a
// "New runs use <the pick>" line in every state (with the default beside it when the pick is another assistant), and a chip (for a phone) that names the chosen assistant and opens the sheet.
// Deterministic component interactions; the phone layout itself is read from presets.css (bar-assistant-css.test.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "./actions.test-helpers.js";
import { PresetPicker } from "./PresetPicker.js";
import { implicitLabel, ownLabel } from "./assistant-words.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));
vi.mock("./LazyPresetSheet.js", async () => {
  const { createElement } = await import("react");
  return { LazyPresetSheet: () => createElement("div", { "data-testid": "sheet-stub" }) };
});
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));

const AT = "2026-01-01T00:00:00Z";
const preset = (id: string, name: string, isDefault: boolean): StudioPreset => ({
  id, entryId: "support", name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: isDefault,
  createdAt: AT, updatedAt: AT, versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId: "support" }]
});
const text = (node: unknown): string => (typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : node !== null && typeof node === "object" && "props" in node ? text((node as { props: { children?: unknown } }).props.children) : "");
const flat = (node: ReactNode): string => text(node);
const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = (file: string) => readFileSync(path.join(src, file), "utf8");

let host: ActionHost | undefined;
function open(chosen: StudioPreset | null, defaultId: string | null, picker: () => ReactElement = () => <PresetPicker entryId="support" entryName="Support" />) {
  const ada = preset("ada", "Ada", defaultId === "ada"), bo = preset("bo", "Bo", defaultId === "bo");
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId: "support", defaultPresetId: defaultId, presets: [ada, bo],
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  const picked = chosen === null ? null : catalog.presets.find((item) => item.id === chosen.id) ?? null;
  fake.controls = {
    catalog, problem: undefined, chosen: picked, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(),
    ref: picked === null ? null : { id: picked.id }, write: vi.fn(), hidden: [], refused: undefined
  };
  host = new ActionHost(picker);
  return host;
}
const one = (id: string) => controls(host!.tree, id)[0];

beforeEach(() => { vi.stubGlobal("document", { activeElement: null, body: {} }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the picker is labelled and names the entry as the app shows it", () => {
  it("has a visible Assistant label (not only for screen readers)", () => {
    open(null, null);
    const label = one("preset-label");
    expect(label, "a preset-label element").toBeDefined();
    expect(flat(label!.props.children)).toBe("Agent");
    expect(label!.props.className ?? "").not.toContain("sr-only");
  });

  it("names the graph's own assistant with the entry's display name", () => {
    open(null, null);
    expect(flat(controls(host!.tree, "preset-option")[0]!.props.children)).toBe("Support's own agent · default");
  });

  it("falls back to the id when no display name is given", () => {
    expect(ownLabel("support")).toBe("support's own agent");
    expect(implicitLabel("support", true)).toBe("support's own agent · default");
    expect((ownLabel as (id: string, name?: string) => string)("support", "Support")).toBe("Support's own agent");
    expect((implicitLabel as (id: string, d: boolean, name?: string) => string)("support", false, "Support")).toBe("Support's own agent");
  });

  it("the chat bar passes the display name", () => {
    expect(source("chat/ChatView.tsx")).toMatch(/<RunSettingsBar entryId=\{entryId\} entryName=\{title\}/);
    expect(source("presets/RunSettingsBar.tsx")).toMatch(/<PresetPicker entryId=\{entryId\} entryName=\{entryName\}/);
  });
});

describe("one name for the assistants sheet", () => {
  it("the bar's button and the turn menu both say Assistants", () => {
    open(null, null);
    expect(flat(one("presets-open")!.props.children)).toBe("Agents");
    expect(source("app/workspace-actions.tsx")).toContain('label: "Agents…"');
    expect(source("app/workspace-actions.tsx")).not.toContain("Change assistant");
  });
});

describe("New runs use <the current choice> beside the picker in every state", () => {
  it("with the graph's own assistant picked and the default", () => {
    open(null, null);
    expect(flat(one("preset-new-runs")?.props.children)).toBe("New runs use Support's own agent");
  });
  it("with an assistant picked that is not the default", () => {
    open(preset("bo", "Bo", false), "ada");
    expect(flat(one("preset-new-runs")?.props.children)).toBe("New runs use Bo (your pick); the default is Ada");
    expect(one("preset-new-runs")?.props["title" as never]).toBe("New runs use Bo (your pick); the default is Ada");
  });
  it("with the graph's own assistant picked while another is the default", () => {
    open(null, "ada");
    expect(flat(one("preset-new-runs")?.props.children)).toBe("New runs use Support's own agent (your pick); the default is Ada");
  });
  it("with the default picked", () => {
    open(preset("ada", "Ada", true), "ada");
    expect(flat(one("preset-new-runs")?.props.children)).toBe("New runs use Ada");
  });
});

describe("the phone's assistant chip", () => {
  it("names the chosen assistant and opens the Assistants sheet", () => {
    open(preset("bo", "Bo", false), null);
    const chip = one("preset-chip");
    expect(chip, "a preset-chip button").toBeDefined();
    expect(chip!.type).toBe("button");
    expect(flat(chip!.props.children)).toContain("Bo");
    expect(controls(host!.tree, "sheet-stub")).toHaveLength(0);
    click(host!, "preset-chip");
    expect(controls(host!.tree, "sheet-stub")).toHaveLength(1);
  });
  it("names the graph's own assistant by the entry's display name", () => {
    open(null, null);
    expect(flat(one("preset-chip")!.props.children)).toContain("Support's own agent");
  });
});
