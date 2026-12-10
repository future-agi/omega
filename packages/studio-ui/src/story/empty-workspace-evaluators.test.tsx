// RED first: render the real empty StoryColumn, real workspace actions and real Evaluators sheet together.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioEntry, type StudioEvaluatorVersion } from "@omega/studio-protocol/client";
import { useWorkspaceActions, type WorkspaceActionsInput } from "../app/workspace-actions.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import type { Conversation } from "./useConversation.js";

const h = vi.hoisted(() => ({ hasTests: true, narrow: false }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: (query: string) => query === "(max-width: 599px)" ? h.narrow : !h.narrow }));
vi.mock("../app/lazy-sheets.js", async () => ({
  LazyEvaluatorsSheet: (await import("../evaluators/EvaluatorsSheet.js")).EvaluatorsSheet, LazyKeyedStoreSheet: (await import("../memory/KeyedStoreSheet.js")).KeyedStoreSheet
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1, restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("./useConversation.js", () => ({ useConversation: (): Conversation => ({ ready: true, totals: false, turns: [], runs: new Map() }) }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: (): ReturnType<typeof import("./reading-level.js").useReadingLevel> => ["answers", noop],
  LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./version-keys.js", () => ({ useVersionKeys: () => undefined }));
vi.mock("./useStoryFollow.js", () => ({ useStoryFollow: () => ({ onScroll: noop, follow: noop, newSteps: 0, following: () => true }), waitingCard: () => null }));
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
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: () => <section data-testid="tests-sheet">Tests</section> }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const noop = () => undefined;
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), pageLink: (hash: string) => hash };
const entry: StudioEntry = { id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" },
  status: "ready", loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture" };
const latest: StudioEvaluatorVersion = { name: "answer-check", version: 2, createdAt: "2026-11-16T00:00:00Z",
  judge: { kind: "output.contains", params: { text: "latest answer" } } };
const story: StoryColumnProps = {
  entryId: "entry", agent: "Entry", purpose: undefined, graph: undefined,
  schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
  threadId: undefined, route: { kind: "entry", entryId: "entry", runId: undefined, xray: 0 }, live: undefined,
  canRun: true, canRetry: false, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};
let input: WorkspaceActionsInput;
let host: ActionHost | undefined;
function EmptyWorkspace() {
  const workspace = useWorkspaceActions(input);
  return <><StoryColumn {...story} turnActions={workspace.actions} />{workspace.sheet}</>;
}
const html = () => renderToStaticMarkup(host!.tree);
const mount = async () => { host = new ActionHost(() => <EmptyWorkspace />); await host.settle(); return host; };
beforeEach(() => {
  h.hasTests = true; h.narrow = false;
  input = { entryId: "entry", agent: "Entry", graph: undefined, readOnly: false, canOpenRecord: true,
    openDrawer: vi.fn(), runAgain: vi.fn(), canListConversations: true, newConversation: vi.fn(async () => undefined),
    runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: vi.fn(), stateless: false, setStateless: vi.fn() };
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.spyOn(api, "entry").mockResolvedValue(entry);
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [latest], total: 1 });
  vi.spyOn(api.evaluators, "getVersion").mockImplementation(async (_name, version) => version === 2 ? latest : {
    ...latest, version: 1, judge: { kind: "output.contains", params: { text: "old answer" } }
  });
  vi.spyOn(api.evaluators, "create").mockResolvedValue(latest);
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Evaluators before the workflow's first turn", () => {
  it("renders Evaluators beside Tests in the actual empty conversation and opens the real sheet", async () => {
    const mounted = await mount();
    expect(controls(mounted.tree, "story-empty")).toHaveLength(1);
    expect(controls(mounted.tree, "story-action-tests")).toHaveLength(1);
    expect(controls(mounted.tree, "story-action-evaluators")).toHaveLength(1);
    expect(html().indexOf('data-testid="story-action-evaluators"')).toBeGreaterThan(html().indexOf('data-testid="story-action-tests"'));
    click(mounted, "story-action-tests"); await mounted.settle();
    expect(controls(mounted.tree, "tests-sheet")).toHaveLength(1);
    click(mounted, "story-action-evaluators"); await mounted.settle();
    expect(controls(mounted.tree, "tests-sheet")).toHaveLength(0);
    expect(html()).toContain('aria-labelledby="evaluators-title"');
    expect(html()).toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(1);
    click(mounted, "evaluators-close");
    expect(html()).not.toContain('aria-labelledby="evaluators-title"');
  });

  it("renders the empty action row when Evaluators is its only eligible action", async () => {
    h.hasTests = false;
    const mounted = await mount();
    expect(controls(mounted.tree, "story-action-tests")).toHaveLength(0);
    expect(controls(mounted.tree, "story-action-settings")).toHaveLength(0);
    expect(controls(mounted.tree, "story-action-evaluators")).toHaveLength(1);
    for (const id of ["record", "timing", "run-again", "new-conversation", "conversations"])
      expect(controls(mounted.tree, `story-action-${id}`)).toHaveLength(0);
    click(mounted, "story-action-evaluators"); await mounted.settle();
    expect(html()).toContain("answer-check");
  });

  it("a narrow empty workflow offers New evaluator beside Tests", async () => {
    h.narrow = true;
    const mounted = await mount();
    expect(controls(mounted.tree, "story-action-tests")).toHaveLength(1);
    expect(controls(mounted.tree, "story-action-evaluators")).toHaveLength(1);
    click(mounted, "story-action-evaluators"); await mounted.settle();
    expect(html()).toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(1);
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    expect(html()).toContain("old answer");
  });
});
