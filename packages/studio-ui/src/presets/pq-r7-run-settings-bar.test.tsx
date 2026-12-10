// The chat bar's run settings: one labelled "Run settings" group holding Assistant, Model and Project, each with a visible label; the
// Project choice shows with no projects (it says how to make one); Make default says what it did in a status line.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "./actions.test-helpers.js";
import { fixture, fresh, useFakeConnection } from "../projects/projects.test-helpers.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));
vi.mock("./LazyPresetSheet.js", async () => {
  const { createElement } = await import("react");
  return { LazyPresetSheet: () => createElement("div", { "data-testid": "sheet-stub" }) };
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => useFakeConnection(), useConnection: () => useFakeConnection() }));
const fake = vi.hoisted(() => ({ controls: undefined as unknown, modelProps: [] as unknown[] }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));
vi.mock("./ModelPicker.js", async () => {
  const { createElement } = await import("react");
  return { ModelPicker: (props: Record<string, unknown>) => { fake.modelProps.push(props); return createElement("div", { "data-testid": "model-stub" }, "Model"); } };
});
vi.mock("./useModelChoice.js", () => ({ useModelChoice: () => ({ chosen: undefined, models: [], choose: vi.fn() }), useReadModels: () => undefined }));

const AT = "2026-01-01T00:00:00Z";
const preset = (id: string, name: string, isDefault: boolean): StudioPreset => ({
  id, entryId: "support", name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: isDefault,
  createdAt: AT, updatedAt: AT, versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId: "support" }]
});
const text = (node: unknown): string => (typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : node !== null && typeof node === "object" && "props" in node ? text((node as { props: { children?: unknown } }).props.children) : "");
const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function presets(chosen: "ada" | null) {
  const ada = preset("ada", "Ada", false);
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId: "support", defaultPresetId: null, presets: [ada],
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  fake.controls = {
    catalog, problem: undefined, chosen: chosen === null ? null : ada, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(),
    ref: chosen === null ? null : { id: "ada" }, write: vi.fn(async () => undefined), hidden: [], refused: undefined
  };
}

let host: ActionHost | undefined;
const settle = async () => { for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };
beforeEach(() => { fresh(); fixture.projects = []; fake.modelProps = []; vi.stubGlobal("document", { activeElement: null, body: {} }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the run settings bar", () => {
  it("groups Assistant, Model and Project under one labelled Run settings bar, with visible labels, and the chat bar uses it", async () => {
    presets(null);
    const { RunSettingsBar } = await import("./RunSettingsBar.js") as unknown as { RunSettingsBar: (props: Record<string, unknown>) => ReactElement };
    host = new ActionHost(() => <RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />);
    await settle();
    const html = renderToStaticMarkup(host.tree);
    expect(html).toMatch(/role="group" aria-label="Run settings"/);
    expect(html).toMatch(/<label class="preset-label" for="preset-picker-support"[^>]*>Agent<\/label>/);
    expect(fake.modelProps.at(-1)).toMatchObject({ entryId: "support", visibleLabel: true });
    expect(html).toMatch(/<label class="preset-label" for="chat-project">Next runs go to<\/label>/);
    expect(readFileSync(path.join(src, "chat/ChatView.tsx"), "utf8")).toMatch(/<RunSettingsBar /);
  });

  it("shows the Project control with no projects, saying how to make one", async () => {
    const { ChatProject } = await import("../projects/ChatProject.js");
    host = new ActionHost(() => <ChatProject value="" onChange={vi.fn()} />);
    await settle();
    const html = renderToStaticMarkup(host.tree);
    expect(html).toContain(">Next runs go to</label>");
    expect(html).toMatch(/<a [^>]*href="#\/projects"[^>]*>No projects yet: create one<\/a>/);
  });

  it("confirms Make default in a status line that names the assistant", async () => {
    presets("ada");
    const { PresetPicker } = await import("./PresetPicker.js");
    host = new ActionHost(() => <PresetPicker entryId="support" entryName="Support" />);
    await settle();
    click(host, "preset-make-default");
    await settle();
    const done = controls(host.tree, "preset-default-done")[0];
    expect(done?.props["role" as never]).toBe("status");
    expect(text(done?.props.children)).toMatch(/^Default agent set to Ada/);
  });
});
