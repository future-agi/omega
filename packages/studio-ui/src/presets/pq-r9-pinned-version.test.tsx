// A version pinned for the next run (Version for the next run = v1 while v2 is active) shows wherever the next run's assistant is named:
// the Assistant select ("Formal support · v1 (pinned)"), the Run settings summary a phone shows, and the Assistants list, whose
// "next run" marker sits on the pinned version.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "./actions.test-helpers.js";
import { fixture, fresh, useFakeConnection } from "../projects/projects.test-helpers.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));
vi.mock("./LazyPresetSheet.js", async () => {
  const { createElement } = await import("react");
  return { LazyPresetSheet: () => createElement("div", { "data-testid": "sheet-stub" }) };
});
const connected = () => {
  const value = useFakeConnection();
  return { ...value, gate: { ...value.gate, info: { server: { name: "omega dev" }, capabilities: ["presets"], store: { deletesRuns: true } } } };
};
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => connected(), useConnection: () => connected() }));
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));
vi.mock("./ModelPicker.js", async () => {
  const { createElement } = await import("react");
  return { ModelPicker: () => createElement("div", { "data-testid": "model-stub" }, "Model") };
});
vi.mock("./useModelChoice.js", () => ({ useModelChoice: () => ({ chosen: undefined, models: [], choose: vi.fn() }), useReadModels: () => undefined }));

const AT = "2026-01-01T00:00:00Z";
const version = (n: number) => ({ version: n, config: {}, createdAt: AT, note: `note ${n}`, name: "Formal support", description: null, entryId: "support" });
const formal: StudioPreset = {
  id: "formal", entryId: "support", name: "Formal support", description: null, incarnation: "formal-i", activeVersion: 2, latestVersion: 2, default: true,
  createdAt: AT, updatedAt: AT, versions: [version(1), version(2)]
};
const text = (node: unknown): string => (typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : node !== null && typeof node === "object" && "props" in node ? text((node as { props: { children?: unknown } }).props.children) : "");

function pinned(pin: number | null) {
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId: "support", defaultPresetId: "formal", presets: [formal],
    options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
  };
  fake.controls = {
    catalog, problem: undefined, chosen: formal, choose: vi.fn(), version: pin, versionGone: undefined, chooseVersion: vi.fn(),
    ref: pin === null ? { id: "formal" } : { id: "formal", version: pin }, write: vi.fn(async () => undefined), hidden: [], refused: undefined
  };
}

let host: ActionHost | undefined;
const settle = async () => { for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };
beforeEach(() => { fresh(); fixture.projects = []; vi.stubGlobal("document", { activeElement: null, body: {} }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const options = (tree: unknown, testId: string) => controls(tree as never, testId)[0]?.props.children;

describe("a pinned version", () => {
  it("names the pinned version in the Assistant selects and the Run settings summary", async () => {
    pinned(1);
    const { RunSettingsBar } = await import("./RunSettingsBar.js") as unknown as { RunSettingsBar: (props: Record<string, unknown>) => ReactElement };
    host = new ActionHost(() => <RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />);
    await settle();
    expect(text(controls(host.tree, "run-settings-summary")[0])).toContain("Formal support · v1 (pinned)");
    expect(text(options(host.tree, "preset-picker"))).toContain("Formal support · v1 (pinned) · default");
    expect(text(options(host.tree, "preset-picker"))).not.toContain("Formal support · v2");
    host.unmount();
    const { AssistantChoice } = await import("./AssistantChoice.js");
    host = new ActionHost(() => <AssistantChoice entryId="support" entryName="Support" />);
    await settle();
    expect(text(options(host.tree, "assistant-select"))).toContain("Formal support · v1 (pinned) · default");
  });

  it("puts the Assistants list's next run marker on the pinned version", async () => {
    pinned(1);
    const { PresetSheet } = await import("./PresetSheet.js");
    host = new ActionHost(() => <PresetSheet entryId="support" entryName="Support" close={vi.fn()} />);
    await settle();
    const html = renderToStaticMarkup(host.tree);
    expect(html).toContain("v2 · default · next run v1 (pinned)");
    expect(html).toMatch(/data-version="1"[\s\S]*?data-testid="preset-version-next"[^>]*>Next run<\/span>/);
    expect(html.match(/data-testid="preset-version-next"/g)).toHaveLength(1);
  });

  it("with no pin, says the active version as before", async () => {
    pinned(null);
    const { RunSettingsBar } = await import("./RunSettingsBar.js") as unknown as { RunSettingsBar: (props: Record<string, unknown>) => ReactElement };
    host = new ActionHost(() => <RunSettingsBar entryId="support" entryName="Support" threadId={undefined} project="" onProject={vi.fn()} />);
    await settle();
    expect(text(controls(host.tree, "run-settings-summary")[0])).toContain("No project · Formal support · Default model");
    expect(text(options(host.tree, "preset-picker"))).toContain("Formal support · v2 · default");
  });
});
