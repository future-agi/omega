// An answer's ⋯ offers Assistants… on a LangGraph bridge entry that takes configurable, even with no context
// schema, no changeable agent, no node fields and no kept setting; the same native entry still offers none.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { useWorkspaceActions, type WorkspaceActionsInput } from "./workspace-actions.js";

const h = vi.hoisted(() => ({ catalog: undefined as StudioPresetCatalog | undefined }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../presets/usePresets.js", () => ({ usePresets: (): PresetControls => ({
  catalog: h.catalog, problem: undefined, chosen: null, ref: null, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), write: vi.fn()
}) }));
vi.mock("../presets/PresetSheet.js", () => ({ PresetSheet: () => null }));
vi.mock("../run-options/RunOptionsSheet.js", () => ({ RunOptionsSheet: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn() }));
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: () => ({ state: "loading" }) }));
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: () => null }));
vi.mock("../evaluators/EvaluatorsSheet.js", () => ({ EvaluatorsSheet: () => null }));

const input: WorkspaceActionsInput = {
  entryId: "graph", agent: "Graph", graph: undefined, readOnly: false, canOpenRecord: false,
  openDrawer: vi.fn(), runAgain: vi.fn(), canListConversations: false, newConversation: undefined,
  runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: vi.fn(), stateless: false, setStateless: vi.fn()
};
let host: ActionHost | undefined;
function Workspace() {
  const workspace = useWorkspaceActions(input);
  return <nav>{workspace.actions.map((action) => <button type="button" key={action.id} data-testid="workspace-action">{action.label}</button>)}</nav>;
}
function labels(options: StudioPresetOptions) {
  h.catalog = { protocol: "studio-presets/1", entryId: "graph", defaultPresetId: null, presets: [], options };
  host = new ActionHost(() => <Workspace />);
  return controls(host.tree, "workspace-action").map((control) => control.props.children);
}
beforeEach(() => { h.catalog = undefined; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("Assistants… on a bridge entry", () => {
  it("is offered when the entry takes configurable", () => {
    expect(labels({ agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] })).toContain("Agents…");
    expect(labels({ agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] })).not.toContain("Change settings…");
  });
  it("is still absent on an entry a setting could not change", () => {
    expect(labels({ agents: [], contextSchema: null, nodes: [], problems: [] })).not.toContain("Agents…");
  });
});
