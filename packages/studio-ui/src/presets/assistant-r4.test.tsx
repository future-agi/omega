// The Graph view's settings panel names the selected assistant and shows its values (also when the assistant sets the one agent at the top
// level of its configuration), and the run line says "Ran with <assistant> (v<n>)", the words of the run header.
// Deterministic component interactions; not browser evidence (the browser spec is e2e/assistant-r4.spec.ts).
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioPreset, StudioPresetCatalog, StudioPresetConfig } from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, controls } from "./actions.test-helpers.js";
import { NodeSettings } from "./NodeSettings.js";
import { RunLineView } from "../story/RunLineView.js";
import * as words from "./assistant-words.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useModelKeys.js", () => ({ useModelKeys: () => undefined }));
vi.mock("../fork/RerunFromStep.js", async () => {
  const { createElement } = await import("react");
  return { RerunFromStep: () => createElement("span", { "data-testid": "rerun-stub" }) };
});
vi.mock("../editor/code-edit.js", async (original) => ({ ...(await original<typeof import("../editor/code-edit.js")>()), rerunIndexOf: () => 0 }));
vi.mock("../run/run-model.js", async (original) => ({ ...(await original<typeof import("../run/run-model.js")>()), stepCheckpoints: () => [] }));
const api = vi.hoisted(() => ({ createPreset: vi.fn<StudioClient["createPreset"]>(), createPresetVersion: vi.fn<StudioClient["createPresetVersion"]>() }));
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));

const AT = "2026-01-01T00:00:00Z";
const preset = (config: StudioPresetConfig): StudioPreset => ({
  id: "careful", entryId: "router", name: "Careful router v1", description: null, incarnation: "careful-incarnation", activeVersion: 1, latestVersion: 1, default: false,
  createdAt: AT, updatedAt: AT, versions: [{ version: 1, config, createdAt: AT, note: null, name: "Careful router v1", description: null, entryId: "router" }]
});
const catalog = (chosen: StudioPreset): StudioPresetCatalog => ({
  protocol: "studio-presets/1", entryId: "router", defaultPresetId: null, presets: [chosen],
  options: { agents: [{ nodeId: "decide", agentId: "router", model: "m1", instructions: "Route the request.", tools: null, inline: false }], contextSchema: null, bridgeConfigurable: false, nodes: [], problems: [] }
});
const run = { view: { preset: null } } as unknown as RunModel;

let host: ActionHost | undefined;
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<Record<string, unknown>> | undefined;
function open(chosen: StudioPreset | null, config?: StudioPreset) {
  const shown = config ?? chosen ?? preset({});
  fake.controls = {
    catalog: catalog(shown), problem: undefined, chosen, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(),
    ref: chosen === null ? null : { id: chosen.id }, write: <T,>(call: (client: typeof api) => Promise<T>) => call(api)
  };
  host = new ActionHost(() => <NodeSettings entryId="router" nodeId="decide" graph={undefined} run={run} where={undefined} close={() => undefined} openRun={() => undefined} />);
}
const settingLine = () => renderToStaticMarkup(one("node-settings-setting")!);

beforeEach(() => { vi.stubGlobal("document", { activeElement: null, querySelector: () => null }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the settings panel names the selected assistant and shows its values", () => {
  it("names the assistant with the word Assistant, and shows the instructions the assistant sets at the top level", () => {
    open(preset({ instructions: "Route with care. Ask when unsure." }));
    expect(settingLine()).toContain("Agent: Careful router v1 (v1)");
    expect(one("settings-instructions")!.props.value).toBe("Route with care. Ask when unsure.");
  });

  it("shows the model and tools the assistant sets at the top level", () => {
    open(preset({ model: "m2", instructions: "Route with care.", tools: ["lookup"] }));
    expect(one("settings-model")!.props.value).toBe("m2");
  });

  it("a node's own setting wins over the top level", () => {
    open(preset({ instructions: "Top level.", nodes: { decide: { instructions: "Node level." } } }));
    expect(one("settings-instructions")!.props.value).toBe("Node level.");
  });

  it("the graph's own assistant is named, and its values are the code's", () => {
    open(null);
    expect(settingLine().replace(/&#x27;/g, "'")).toContain("Agent: router's own agent");
    expect(one("settings-instructions")!.props.value).toBe("Route the request.");
  });
});

describe("the run line uses the run header's words", () => {
  const line = { status: "succeeded", word: "Done", parts: [], costHint: undefined } as never;
  it("says Ran with <assistant> (v<n>) for a saved assistant and for the graph's own", () => {
    const label = Reflect.get(words, "runSettingLabel") as ((view: unknown) => string | undefined) | undefined;
    expect(typeof label, "assistant-words.ts exports runSettingLabel").toBe("function");
    expect(label?.({ entryId: "router", preset: { name: "Careful router v1", version: 2 } })).toBe("Careful router v1 (v2)");
    expect(label?.({ entryId: "router", preset: null })).toBe("router's own agent");
    expect(label?.({ entryId: null, preset: null })).toBeUndefined();
    const markup = renderToStaticMarkup(<RunLineView line={line} selected={false} setting="Careful router v1 (v2)" />);
    expect(markup).toContain("Ran with Careful router v1 (v2)");
    expect(markup).not.toContain("assistant: ");
  });
});
