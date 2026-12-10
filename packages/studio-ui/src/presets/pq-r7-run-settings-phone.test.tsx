// Run settings on a phone and the required assistant fields. Below 600 px the chat bar's Run settings are one summary row
// ("<project> · <assistant> · <model>") that opens a sheet with the full controls, each a 44 px target and no label cut with an ellipsis
// (read from presets.css as written; jsdom draws no layout). An assistant missing a required context value cannot be saved, and while it
// is chosen Send is disabled with the reason beside it, tied to the button.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioPreset, StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { fixture, fresh, useFakeConnection } from "../projects/projects.test-helpers.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));
vi.mock("./LazyPresetSheet.js", async () => {
  const { createElement } = await import("react");
  return { LazyPresetSheet: () => createElement("div", { "data-testid": "sheet-stub" }) };
});
vi.mock("./AgentFields.js", () => ({ AgentFields: () => null }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => useFakeConnection(), useConnection: () => useFakeConnection() }));
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));
vi.mock("./ModelPicker.js", async () => {
  const { createElement } = await import("react");
  return { ModelPicker: () => createElement("div", { "data-testid": "model-stub" }, "Model") };
});
vi.mock("./useModelChoice.js", () => ({ useModelChoice: () => ({ chosen: undefined, models: [], choose: vi.fn() }), useReadModels: () => undefined }));

const AT = "2026-01-01T00:00:00Z";
const schema: NonNullable<StudioPresetOptions["contextSchema"]> = {
  type: "object", required: ["tier"], properties: { tier: { type: "string", title: "tier" }, locale: { type: "string", title: "locale" } }
};
const preset = (id: string, name: string, context: Record<string, string> | undefined): StudioPreset => ({
  id, entryId: "support", name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: false,
  createdAt: AT, updatedAt: AT,
  versions: [{ version: 1, config: context === undefined ? { model: "gpt-5" } : { context }, createdAt: AT, note: null, name, description: null, entryId: "support" }]
});
const api = { createPreset: vi.fn<StudioClient["createPreset"]>(), createPresetVersion: vi.fn<StudioClient["createPresetVersion"]>() };
function presets(chosen: StudioPreset | null) {
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId: "support", defaultPresetId: null, presets: chosen === null ? [] : [chosen],
    options: { agents: [], contextSchema: schema, bridgeConfigurable: false, nodes: [], problems: [] }
  };
  fake.controls = {
    catalog, problem: undefined, chosen, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(),
    ref: chosen === null ? null : { id: chosen.id }, write: <T,>(call: (client: typeof api) => Promise<T>) => call(api), hidden: [], refused: undefined
  };
}
const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
interface Rule { readonly media: string | undefined; readonly selectors: readonly string[]; readonly declarations: ReadonlyMap<string, string> }
function rulesOf(file: string): Rule[] {
  const text = readFileSync(path.join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const found: Rule[] = [];
  const walk = (body: string, media: string | undefined) => {
    let at = 0;
    for (;;) {
      const open = body.indexOf("{", at);
      if (open < 0) return;
      let depth = 1, end = open + 1;
      while (depth > 0 && end < body.length) { if (body[end] === "{") depth += 1; else if (body[end] === "}") depth -= 1; end += 1; }
      const prelude = squeeze(body.slice(at, open));
      const inner = body.slice(open + 1, end - 1);
      if (prelude.startsWith("@media")) walk(inner, squeeze(prelude.slice("@media".length)));
      else if (!prelude.startsWith("@")) {
        const declarations = new Map<string, string>();
        for (const part of inner.split(";")) { const colon = part.indexOf(":"); if (colon > 0) declarations.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1))); }
        found.push({ media, selectors: prelude.split(",").map(squeeze), declarations });
      }
      at = end;
    }
  };
  walk(text, undefined);
  return found;
}
const PHONE = "(max-width: 599px)";

let host: ActionHost | undefined;
const settle = async () => { for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };
beforeEach(() => { fresh(); fixture.projects = []; api.createPreset.mockReset().mockResolvedValue(preset("saved", "Pro tier", {})); vi.stubGlobal("document", { activeElement: null, body: {} }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Run settings below 600 px", () => {
  it("collapse to one summary row that opens a sheet with the full controls, 44 px targets and no cut labels", () => {
    const rules = rulesOf("presets/presets.css");
    const phone = rules.filter((rule) => rule.media === PHONE);
    const shows = (selector: string, property: string) => phone.find((rule) => (rule.selectors.includes(selector) || rule.selectors.join(", ") === selector) && rule.declarations.has(property))?.declarations.get(property);
    expect(rules.find((rule) => rule.media === undefined && rule.selectors.includes(".run-settings-summary"))?.declarations.get("display")).toBe("none");
    expect(shows(".run-settings-summary", "display")).toMatch(/flex/);
    expect(shows(".run-settings-summary", "min-height")).toBe("44px");
    expect(shows(".run-settings-bar:not(.run-settings-open) .run-settings-controls", "display")).toBe("none");
    expect(shows(".run-settings-open .run-settings-controls", "position")).toBe("fixed");
    expect(shows(".run-settings-bar :is(button, select, a)", "min-height")).toBe("44px");
    expect(shows(".run-settings-bar .preset-chip", "display")).toBe("none");
    expect(shows(".run-settings-bar :is(.preset-new-runs, .preset-select, .quiet, .preset-label)", "white-space")).toBe("normal");
    for (const rule of phone.filter((item) => item.selectors.some((selector) => selector.includes("run-settings")))) {
      expect(rule.declarations.get("text-overflow") ?? "clip", rule.selectors.join(", ")).not.toBe("ellipsis");
    }
  });

  it("the summary row names the assistant, the model and the project, and opens and closes the sheet", async () => {
    presets(preset("pro", "Pro tier", { tier: "pro" }));
    const { RunSettingsBar } = await import("./RunSettingsBar.js");
    host = new ActionHost(() => <RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />);
    await settle();
    const summary = controls(host.tree, "run-settings-summary")[0];
    expect(summary?.props["aria-expanded" as never]).toBe(false);
    expect(renderToStaticMarkup(summary!)).toContain("No project · Pro tier · Default model");
    click(host, "run-settings-summary"); await settle();
    expect(controls(host.tree, "run-settings-summary")[0]?.props["aria-expanded" as never]).toBe(true);
    expect(controls(host.tree, "run-settings-bar")[0]?.props.className).toContain("run-settings-open");
    click(host, "run-settings-close"); await settle();
    expect(controls(host.tree, "run-settings-bar")[0]?.props.className).not.toContain("run-settings-open");
  });
});

describe("required assistant fields", () => {
  it("an assistant missing a required value says so in Run settings, and Send is disabled with the reason tied to it", async () => {
    presets(preset("pro", "Pro tier", {}));
    const { RunSettingsBar } = await import("./RunSettingsBar.js");
    const { runBlocked } = await import("./required-context.js");
    host = new ActionHost(() => <RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />);
    await settle();
    expect(renderToStaticMarkup(host.tree)).toContain("Pro tier has no tier, which it needs to run.");
    expect(runBlocked(fake.controls as never)).toBe("Fill in tier to run");
    const { Composer } = await import("../chat/Composer.js");
    const html = renderToStaticMarkup(<Composer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={vi.fn()} blocked="Fill in tier to run" /> as ReactElement);
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*aria-describedby="chat-blocked"[^>]*>Send<\/button>/);
    expect(html).toMatch(/id="chat-blocked"[^>]*>Fill in tier to run<\/p>/);
    expect(readFileSync(path.join(src, "chat/ChatView.tsx"), "utf8")).toMatch(/blocked=\{runBlocked\(presets\)\}/);
  });

  it("an assistant that sets no context runs as the server does: no reason in Run settings and Send is not blocked", async () => {
    presets(preset("fast", "Fast model", undefined));
    const { RunSettingsBar } = await import("./RunSettingsBar.js");
    const { runBlocked } = await import("./required-context.js");
    host = new ActionHost(() => <RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />);
    await settle();
    expect(controls(host.tree, "run-settings-missing")).toHaveLength(0);
    expect(runBlocked(fake.controls as never)).toBeUndefined();
    presets(preset("pro", "Pro tier", { locale: "en" }));
    expect(runBlocked(fake.controls as never)).toBe("Fill in tier to run");
  });

  it("Save assistant saves a draft that sets no context", async () => {
    presets(null);
    const { PresetEditor } = await import("./PresetEditor.js");
    host = new ActionHost(() => <PresetEditor entryId="support" options={{ agents: [], nodes: [], problems: [], contextSchema: schema }} done={() => undefined} />);
    change(host, "preset-name", "Fast model");
    (controls(host.tree, "preset-editor")[0]!.props as unknown as { onSubmit: (event: unknown) => void }).onSubmit({ preventDefault: vi.fn() }); host.render(); await settle();
    expect(api.createPreset).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(host.tree)).not.toContain("Fill in tier");
  });

  it("Save assistant refuses a context that leaves out a required value and the field says so", async () => {
    presets(null);
    const { PresetEditor } = await import("./PresetEditor.js");
    host = new ActionHost(() => <PresetEditor entryId="support" options={{ agents: [], nodes: [], problems: [], contextSchema: schema }} done={() => undefined} />);
    change(host, "preset-name", "Pro tier");
    click(host, "preset-context-mode");
    change(host, "preset-context", '{"locale":"en"}');
    (controls(host.tree, "preset-editor")[0]!.props as unknown as { onSubmit: (event: unknown) => void }).onSubmit({ preventDefault: vi.fn() }); host.render(); await settle();
    expect(api.createPreset).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(host.tree)).toContain("Fill in tier.");
  });
});
