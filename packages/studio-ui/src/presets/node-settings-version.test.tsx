// Settings for a node and a pinned preset version: the form, the next runs and Rerun from this step use one version.
// With a version pinned for the next runs, the setting line names it, the form starts from it, Save builds on it and the
// rerun sends it; with none, all of them use the active version. Deterministic component interactions; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioPreset, StudioPresetCatalog, StudioPresetConfig, StudioPresetRef } from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, change, controls } from "./actions.test-helpers.js";
import { NodeSettings } from "./NodeSettings.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useModelKeys.js", () => ({ useModelKeys: () => undefined }));
// The rerun's own dry run is RerunFromStep's concern; here it only shows what NodeSettings hands it.
vi.mock("../fork/RerunFromStep.js", async () => {
  const { createElement } = await import("react");
  return {
    RerunFromStep: ({ extra, version }: { readonly extra: { readonly preset?: StudioPresetRef | null }; readonly version: string }) =>
      createElement("span", { "data-testid": "rerun-stub", "data-preset": JSON.stringify(extra.preset ?? null), "data-shown": version })
  };
});
vi.mock("../editor/code-edit.js", async (original) => ({ ...(await original<typeof import("../editor/code-edit.js")>()), rerunIndexOf: () => 0 }));
vi.mock("../run/run-model.js", async (original) => ({ ...(await original<typeof import("../run/run-model.js")>()), stepCheckpoints: () => [] }));
const api = vi.hoisted(() => ({ createPreset: vi.fn<StudioClient["createPreset"]>(), createPresetVersion: vi.fn<StudioClient["createPresetVersion"]>() }));
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));

const AT = "2026-01-01T00:00:00Z";
const instructionsOf = (text: string): StudioPresetConfig => ({ nodes: { draft: { instructions: text } } });
// Support: v1 sets the draft node's instructions and a context value; v2, the active one, sets other instructions only.
const support: StudioPreset = {
  id: "support", entryId: "entry", name: "Support", description: null, incarnation: "support-incarnation", activeVersion: 2, latestVersion: 2, default: false, createdAt: AT, updatedAt: AT,
  versions: [
    { version: 1, config: { ...instructionsOf("Answer in one line."), context: { tone: "plain" } }, createdAt: AT, note: null, name: "Support", description: null, entryId: "entry" },
    { version: 2, config: instructionsOf("Answer in detail."), createdAt: AT, note: null, name: "Support", description: null, entryId: "entry" }
  ]
};
const catalog: StudioPresetCatalog = {
  protocol: "studio-presets/1", entryId: "entry", defaultPresetId: null, presets: [support],
  options: {
    agents: [{ nodeId: "draft", agentId: "writer", model: "m1", instructions: "Answer.", tools: null, inline: false }],
    contextSchema: null, bridgeConfigurable: true, nodes: [], problems: []
  }
};
const run = { view: { preset: null } } as unknown as RunModel;

let host: ActionHost | undefined;
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<Record<string, unknown>> | undefined;
function open(version: number | null) {
  fake.controls = {
    catalog, problem: undefined, chosen: support, choose: vi.fn(), version, versionGone: undefined, chooseVersion: vi.fn(),
    ref: version === null ? { id: "support" } : { id: "support", version },
    write: <T,>(call: (client: typeof api) => Promise<T>) => call(api)
  };
  host = new ActionHost(() => <NodeSettings entryId="entry" nodeId="draft" graph={undefined} run={run} where={undefined} close={() => undefined} openRun={() => undefined} />);
}
const settingLine = () => renderToStaticMarkup(one("node-settings-setting")!);

beforeEach(() => {
  api.createPreset.mockReset();
  api.createPresetVersion.mockReset().mockResolvedValue({ ...support, activeVersion: 3, latestVersion: 3 });
  vi.stubGlobal("document", { activeElement: null, querySelector: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("settings for a node with a pinned preset version", () => {
  it("shows, names and reruns the pinned version, not the active one", () => {
    open(1);
    expect(settingLine()).toContain("Agent: Support (v1, pinned)");
    expect(one("settings-instructions")!.props.value).toBe("Answer in one line.");
    expect(JSON.parse(String(one("rerun-stub")!.props["data-preset"]))).toEqual({ id: "support", version: 1 });
  });

  it("saves the next version from the pinned version's settings", async () => {
    open(1);
    change(host!, "settings-instructions", "Answer in two lines.");
    (one("node-settings")!.props.onKeyDown as (event: unknown) => void)({ key: "Enter", metaKey: true, ctrlKey: false, preventDefault: vi.fn() });
    await host!.settle();
    expect(api.createPresetVersion).toHaveBeenCalledTimes(1);
    const [id, body] = api.createPresetVersion.mock.calls[0]!;
    expect(id).toBe("support");
    expect(body.config).toEqual({ nodes: { draft: { instructions: "Answer in two lines." } }, context: { tone: "plain" } });
  });

  it("with no pin, shows and reruns the active version", () => {
    open(null);
    expect(settingLine()).toContain("Agent: Support (v2)");
    expect(settingLine()).not.toContain("pinned");
    expect(one("settings-instructions")!.props.value).toBe("Answer in detail.");
    expect(JSON.parse(String(one("rerun-stub")!.props["data-preset"]))).toEqual({ id: "support", version: 2 });
  });
});
