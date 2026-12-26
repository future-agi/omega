// RED first: exercise the existing workspace hook, without importing the new sheet on the unchanged base.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioEntry, type StudioEvaluatorVersion } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { useWorkspaceActions, type WorkspaceActionsInput } from "./workspace-actions.js";

const h = vi.hoisted(() => ({ hasTests: true }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => false }));
vi.mock("./lazy-sheets.js", async () => ({
  LazyEvaluatorsSheet: (await import("../evaluators/EvaluatorsSheet.js")).EvaluatorsSheet, LazyKeyedStoreSheet: (await import("../memory/KeyedStoreSheet.js")).KeyedStoreSheet
}));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: (): PresetControls => ({
  catalog: undefined, problem: undefined, chosen: null, ref: undefined, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), write: connection.call
}) }));
vi.mock("../presets/PresetSheet.js", () => ({ PresetSheet: () => null }));
vi.mock("../run-options/RunOptionsSheet.js", () => ({ RunOptionsSheet: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn() }));
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: (): ReturnType<typeof import("../datasets/useDatasets.js").useDatasetList> => ({
  state: "ready", value: { protocol: "studio-datasets/1", location: null,
    datasets: h.hasTests ? [{ name: "answers", rows: 1, updatedAt: null, entries: ["entry"] }] : [] }
}) }));
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: ({ close, readOnly }: import("react").ComponentProps<typeof import("../datasets/DatasetsSheet.js").DatasetsSheet>) =>
  <section data-testid="tests-sheet"><p>{readOnly}</p><button type="button" data-testid="tests-close" onClick={close}>Close tests</button></section> }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const entry: StudioEntry = { id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" },
  status: "ready", loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture" };
const latest: StudioEvaluatorVersion = { name: "answer-check", version: 2, createdAt: "2026-11-16T00:00:00Z",
  judge: { kind: "output.contains", params: { text: "latest answer" } } };
let input: WorkspaceActionsInput;
let host: ActionHost | undefined;
function Workspace() {
  const workspace = useWorkspaceActions(input);
  return <><nav>{workspace.actions.map((action) => <button type="button" key={action.id} data-testid="workspace-action"
    onClick={() => { void action.select("run"); }}>{action.label}</button>)}</nav>{workspace.sheet}</>;
}
function mount(overrides: Partial<WorkspaceActionsInput> = {}) {
  input = { ...input, ...overrides };
  host = new ActionHost(() => <Workspace />);
  return host;
}
const labels = () => controls(host!.tree, "workspace-action").map((control) => control.props.children);
const html = () => renderToStaticMarkup(host!.tree);
async function select(label: string) {
  const index = labels().indexOf(label);
  expect(index, `${label} must be offered by the workspace`).toBeGreaterThanOrEqual(0);
  await vi.dynamicImportSettled();
  click(host!, "workspace-action", index);
  await host!.settle();
}
beforeEach(() => {
  h.hasTests = true;
  input = { entryId: "entry", agent: "Entry", graph: undefined, readOnly: false, canOpenRecord: true,
    openDrawer: vi.fn(), runAgain: vi.fn(), canListConversations: false, newConversation: undefined,
    runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: vi.fn(), stateless: false, setStateless: vi.fn() };
  vi.spyOn(api, "entry").mockResolvedValue(entry);
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [latest], total: 1 });
  vi.spyOn(api.evaluators, "getVersion").mockImplementation(async (_name, version) => version === 2 ? latest : {
    ...latest, version: 1, judge: { kind: "output.contains", params: { text: "old answer" } }
  });
  vi.spyOn(api.evaluators, "create").mockResolvedValue(latest);
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("workspace Evaluators action", () => {
  it("offers Evaluators immediately beside Tests and opens and closes the real sheet", async () => {
    const mounted = mount();
    const items = labels(), tests = items.indexOf("Tests…");
    expect(tests).toBeGreaterThanOrEqual(0);
    expect(items[tests + 1]).toBe("Evaluators…");
    await select("Evaluators…");
    expect(html()).toContain('aria-labelledby="evaluators-title"');
    expect(html()).toContain("answer-check");
    expect(html()).toContain("latest answer");
    expect(api.entry).toHaveBeenCalledWith("entry");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(1);
    expect(controls(mounted.tree, "evaluator-next")).toHaveLength(1);
    click(mounted, "evaluators-close");
    expect(html()).not.toContain('aria-labelledby="evaluators-title"');
  });

  it("offers the registry before the agent has any tests", async () => {
    h.hasTests = false;
    mount();
    await select("Evaluators…");
    expect(html()).toContain("answer-check");
  });

  it("offers Tests… before the agent has any, for the first ones, but not where nothing can be changed", () => {
    h.hasTests = false;
    mount();
    expect(labels()).toContain("Tests…");
    host!.unmount();
    mount({ readOnly: true });
    expect(labels()).not.toContain("Tests…");
  });

  const readOnlyPages: Array<{ name: string; overrides: Partial<WorkspaceActionsInput> }> = [
    { name: "broken", overrides: { readOnly: true, loadProblem: { module: "./entry.ts",
      error: { code: "module_failed", message: "Could not load", hint: null } } } },
    { name: "non-runnable", overrides: { readOnly: true } }
  ];
  it.each(readOnlyPages)("keeps Tests and Evaluators readable on a $name workspace without create actions", async ({ overrides }) => {
    // The workspace's current gate must win even if the sheet's own entry read still says ready.
    const mounted = mount(overrides);
    expect(labels()).toContain("Tests…");
    expect(labels()).not.toContain("Run this turn again");
    await select("Evaluators…");
    expect(html()).toContain("answer-check");
    expect(html()).toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(0);
    expect(controls(mounted.tree, "evaluator-next")).toHaveLength(0);
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    expect(html()).toContain("old answer");
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it("applies a read-only workspace change to an already-open evaluator editor", async () => {
    const mounted = mount(); await select("Evaluators…");
    click(mounted, "evaluator-new"); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-save")).toHaveLength(1);
    input = { ...input, readOnly: true };
    mounted.render(); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-save")).toHaveLength(0);
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(0);
    expect(html()).toContain("answer-check");
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it("replaces Tests with Evaluators and back rather than opening both sheets", async () => {
    const mounted = mount({ readOnly: true });
    await select("Tests…");
    expect(controls(mounted.tree, "tests-sheet")).toHaveLength(1);
    expect(html()).toContain("Running them needs Entry to run here.");
    await select("Evaluators…");
    expect(controls(mounted.tree, "tests-sheet")).toHaveLength(0);
    expect(html()).toContain("answer-check");
    await select("Tests…");
    expect(controls(mounted.tree, "tests-sheet")).toHaveLength(1);
    expect(html()).not.toContain('aria-labelledby="evaluators-title"');
  });
});
