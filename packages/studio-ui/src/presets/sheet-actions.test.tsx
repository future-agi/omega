// @vitest-environment jsdom
// The Assistants sheet's own rows, drawn in a DOM: the detail's actions read on one line each ("Make default", whichever
// assistant the heading names), a nameless save says so under the Name box and focuses it, the delete question asks with
// two real buttons and a delete leaves "Deleted <name>" in the sheet, the graph's own assistant shows Delete disabled
// with its reason, and a save brings the saved assistant's heading and actions back to the top of the column.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { PresetSheet } from "./PresetSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "assistants", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const options: StudioPresetOptions = { agents: [], contextSchema: null, bridgeConfigurable: false, nodes: [], problems: [] };
let sequence = 0;
let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); localStorage.clear(); });

function preset(entryId: string, id: string, name: string, isDefault: boolean, version = 1): StudioPreset {
  return {
    id, entryId, name, description: null, incarnation: `${id}-i`, activeVersion: version, latestVersion: version, default: isDefault,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    versions: Array.from({ length: version }, (_, i) => ({ version: i + 1, config: { instructions: `v${i + 1}` }, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId }))
  };
}

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function mount(defaultId: string | null = null) {
  const entryId = `graph-${++sequence}`;
  let catalog: StudioPresetCatalog = { protocol: "studio-presets/1", entryId, defaultPresetId: defaultId, options,
    presets: [preset(entryId, "ada", "Ada", defaultId === "ada"), preset(entryId, "bo", "Bo", defaultId === "bo")] };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  vi.spyOn(connection.api, "deletePreset").mockImplementation((async (id: string) => {
    catalog = { ...catalog, presets: catalog.presets.filter((item) => item.id !== id) };
    return { deleted: id };
  }) as never);
  vi.spyOn(connection.api, "createPresetVersion").mockImplementation((async (id: string) => {
    const next = preset(entryId, id, catalog.presets.find((item) => item.id === id)!.name, false, 2);
    catalog = { ...catalog, presets: catalog.presets.map((item) => item.id === id ? next : item) };
    return next;
  }) as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<ConnectionProvider connection={connection}><PresetSheet entryId={entryId} close={() => undefined} /></ConnectionProvider>));
  await settle();
  return { entryId, connection };
}
const $ = <T extends Element = HTMLElement>(selector: string) => host!.querySelector<T>(selector);
const byId = (id: string) => $<HTMLButtonElement>(`[data-testid="${id}"]`);
const row = async (index: number) => { act(() => host!.querySelectorAll<HTMLButtonElement>("[data-testid=preset-row]")[index]!.click()); await settle(); };

describe("sheet item 1: the detail's actions read on one line", () => {
  it("the default assistant's default control says Make default, not a sentence naming another assistant", async () => {
    await mount("ada");
    await row(1);
    expect(byId("preset-default")!.textContent).toBe("Make default");
    await row(2);
    expect(byId("preset-default")!.textContent).toBe("Make default");
  });

  it("a detail action never wraps its label, and the row wraps between buttons at every width", () => {
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "presets.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const top = css.split("@media")[0]!;
    expect(top).toMatch(/\.preset-detail \.sheet-actions\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap/);
    expect(top).toMatch(/\.preset-detail \.sheet-actions > \*[^{]*\{[^}]*white-space:\s*nowrap/);
    expect(top).toMatch(/\.preset-confirm-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  });
});

describe("sheet item 2: a nameless save is answered under the Name box", () => {
  it("focuses Name, marks it invalid and describes it with the message right under it", async () => {
    await mount();
    act(() => byId("preset-new")!.click()); await settle();
    act(() => byId("preset-save")!.click()); await settle();
    const input = byId("preset-name") as unknown as HTMLInputElement;
    const message = byId("preset-name-problem")!;
    expect(message.textContent).toBe("Name the agent.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(message.id);
    expect(document.activeElement).toBe(input);
    expect(input.closest(".preset-field")!.nextElementSibling).toBe(message);
    expect($(".preset-editor-foot")!.textContent).not.toContain("Name the agent.");
    act(() => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; set.call(input, "Cy"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(byId("preset-name-problem")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });
});

describe("sheet item 3: deleting is asked with real buttons and leaves a note", () => {
  it("Delete and Keep are buttons on their own row, and a delete says Deleted <name>", async () => {
    const { connection } = await mount();
    await row(1);
    act(() => byId("preset-delete")!.click()); await settle();
    const confirm = byId("preset-delete-confirm")!;
    expect(confirm.className).toBe("button");
    expect(confirm.dataset["variant"]).toBe("danger");
    const keep = byId("preset-delete-keep")!;
    expect(keep.className).toBe("button");
    expect(keep.dataset["variant"]).toBe("secondary");
    expect(confirm.parentElement!.className).toBe("preset-confirm-actions");
    expect(keep.parentElement).toBe(confirm.parentElement);
    act(() => keep.click()); await settle();
    expect(byId("preset-delete-confirm")).toBeNull();
    act(() => byId("preset-delete")!.click()); await settle();
    act(() => byId("preset-delete-confirm")!.click()); await settle();
    expect(connection.api.deletePreset).toHaveBeenCalledWith("ada");
    const note = byId("preset-deleted")!;
    expect(note.getAttribute("role")).toBe("status");
    expect(note.textContent).toBe("Deleted Ada.");
  });

  it("the graph's own assistant shows Delete disabled, with its reason", async () => {
    await mount();
    expect(byId("preset-delete")).toBeNull();
    const own = byId("preset-delete-own")!;
    const reason = "It is the graph's own code, so it can't be deleted.";
    expect(own.textContent).toBe("Delete");
    expect(own.disabled).toBe(true);
    expect(own.title).toBe(reason);
    expect(own.getAttribute("aria-description")).toBe(reason);
    expect(host!.textContent).toContain(reason);
  });
});

describe("sheet item 4: a save brings the saved assistant's heading and actions into view", () => {
  it("scrolls the column to its top and the heading into view", async () => {
    const scrollTo = vi.fn();
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: scrollTo });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    try {
      await mount();
      await row(1);
      act(() => byId("preset-edit")!.click()); await settle();
      act(() => byId("preset-note")!.focus());
      const note = byId("preset-note") as unknown as HTMLInputElement;
      act(() => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; set.call(note, "x"); note.dispatchEvent(new Event("input", { bubbles: true })); });
      scrollTo.mockClear(); scrollIntoView.mockClear();
      act(() => byId("preset-save")!.click()); await settle();
      expect(byId("preset-detail")).not.toBeNull();
      const main = $(".preset-main")!;
      expect(scrollTo.mock.contexts).toContain(main);
      expect(scrollTo.mock.calls.some(([arg]) => (arg as ScrollToOptions).top === 0)).toBe(true);
      const heading = $(".preset-detail .section-title");
      expect(scrollIntoView.mock.contexts).toContain(heading);
    } finally {
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});
