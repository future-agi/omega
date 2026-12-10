// Registry, lifecycle/props and pending-save regressions. Each revision's tests were authored before its product fix.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioEntry, type StudioEvaluatorDeleted, type StudioEvaluatorVersion, type StudioExperiment, type StudioExperimentSummary } from "@omega/studio-protocol/client";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { EvaluatorsSheet } from "./EvaluatorsSheet.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { runMenuItems } from "../run-options/RunMenu.js";

const h = vi.hoisted(() => ({ narrow: false, broken: false, ready: true, generation: 1, epoch: 0, close: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: h.epoch, gate: { kind: h.ready ? "ready" : "unreachable" } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => h.narrow }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: h.generation }) }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="evaluator-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const old: StudioEvaluatorVersion = { name: "answer-check", version: 1, createdAt: "2026-11-15T00:00:00Z", judge: { kind: "output.contains", params: { text: "old answer" } } };
const latest: StudioEvaluatorVersion = { name: "answer-check", version: 2, createdAt: "2026-11-16T00:00:00Z", description: "Checks the answer", judge: { kind: "output.contains", params: { text: "latest answer" } } };
const other: StudioEvaluatorVersion = { name: "run-check", version: 1, createdAt: "2026-11-16T01:00:00Z", judge: { kind: "workflow.status", params: { status: "succeeded" } } };
const entry = (): StudioEntry => ({ id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: h.broken ? { code: "module_failed", message: "Could not load", hint: null } : null,
  runnable: !h.broken, default: true, fingerprint: "sha256:fixture" });
let host: ActionHost | undefined;
function mount() {
  const registration = STUDIO_DRAWERS.find((item) => item.id === "evaluators");
  expect(registration, "Evaluators sheet must be registered").toBeDefined();
  const Drawer = EvaluatorsSheet;
  host = new ActionHost(() => <Drawer close={h.close} entryId="entry" />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const spec = () => renderToStaticMarkup(controls(host!.tree, "evaluator-spec")[0]);
const createForm = async () => { const mounted = mount(); await mounted.settle(); click(mounted, "evaluator-new"); return mounted; };
const experiment = (id: string, evaluators: StudioExperiment["evaluators"]): StudioExperiment => ({
  protocol: "studio-experiments/1", id, name: `Experiment ${id}`, dataset: "answers", entryId: "entry", preset: null,
  status: "completed", total: 0, done: 0, scored: 0, passed: 0, score: null, createdAt: latest.createdAt,
  updatedAt: latest.createdAt, endedAt: latest.createdAt, problem: null, evaluators, results: []
});
function storedExperiments(rows: readonly StudioExperiment[]) {
  // The list route has summaries, not evaluator specs; provenance must come from detail reads.
  const summaries: StudioExperimentSummary[] = rows.map(({ evaluators: _evaluators, results: _results, ...summary }) => summary);
  vi.mocked(api.experiments).mockResolvedValue({ protocol: "studio-experiments/1", experiments: summaries });
  vi.mocked(api.experiment).mockImplementation(async (id) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (row === undefined) throw new Error("Unknown experiment fixture");
    return row;
  });
}
const usage = () => renderToStaticMarkup(controls(host!.tree, "evaluator-usage")[0]);
beforeEach(() => {
  vi.clearAllMocks(); h.narrow = false; h.broken = false; h.ready = true; h.generation = 1; h.epoch = 0;
  vi.spyOn(api, "entry").mockImplementation(async () => entry());
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [latest, other], total: 2 });
  vi.spyOn(api.evaluators, "get").mockResolvedValue(latest);
  vi.spyOn(api.evaluators, "getVersion").mockImplementation(async (name, version) => name === other.name ? other : version === 1 ? old : latest);
  vi.spyOn(api.evaluators, "create").mockImplementation(async (request) => ({ ...request, version: request.name === latest.name ? 3 : 1, createdAt: "2026-11-17T00:00:00Z" }));
  vi.spyOn(api.evaluators, "remove").mockImplementation(async (name): Promise<StudioEvaluatorDeleted> => ({ protocol: 1, evaluator: name, versions: name === latest.name ? 2 : 1 }));
  vi.spyOn(api, "experiments").mockResolvedValue({ protocol: "studio-experiments/1", experiments: [] });
  vi.spyOn(api, "experiment").mockRejectedValue(new Error("Unexpected experiment detail read"));
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Evaluators sheet", () => {
  it("registers a view-only Evaluators action that opens without a run", () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "evaluators");
    expect(item, "Evaluators menu item must be registered").toBeDefined();
    expect(item!.label).toBe("Evaluators…");
    expect(item!.available(undefined)).toBe(true);
    expect(runMenuItems(STUDIO_MENU_ITEMS, true)).toContain(item);
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("evaluators");
  });

  it("lists evaluator names, latest versions, kinds, summaries and creation times", async () => {
    const mounted = mount(); await mounted.settle();
    for (const text of ["answer-check", "Version 2", "output.contains", "Checks the answer", "2026-11-16T00:00:00Z", "run-check"]) expect(html()).toContain(text);
    expect(controls(mounted.tree, "evaluator-choice")).toHaveLength(2);
    expect(api.evaluators.list).toHaveBeenCalled();
  });

  it("shows an actionable empty state", async () => {
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [], total: 0 });
    const mounted = mount(); await mounted.settle();
    expect(html()).toContain("No evaluators yet.");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(1);
    expect(controls(mounted.tree, "evaluator-next")).toHaveLength(0);
  });

  it("shows a selected version's read-only JSON and switches evaluator without stale JSON", async () => {
    const mounted = mount(); await mounted.settle();
    expect(spec()).toContain("latest answer");
    change(mounted, "evaluator-version", "1");
    expect(spec()).not.toContain("latest answer");
    await mounted.settle();
    expect(api.evaluators.getVersion).toHaveBeenCalledWith("answer-check", 1);
    expect(spec()).toContain("old answer");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    expect(spec()).toContain("workflow.status");
    expect(spec()).not.toContain("old answer");
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
  });

  it("creates a named evaluator with the edited spec and refreshes the list", async () => {
    const mounted = await createForm();
    change(mounted, "evaluator-name", "new-check");
    change(mounted, "evaluator-json", JSON.stringify(other.judge));
    const saved: StudioEvaluatorVersion = { ...other, name: "new-check" };
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [latest, other, saved], total: 3 });
    vi.mocked(api.evaluators.getVersion).mockResolvedValue(saved);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith({ name: "new-check", judge: other.judge });
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
    expect(html()).toContain("new-check");
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
  });

  it("prefills New version from the latest spec even while viewing an older version", async () => {
    const mounted = mount(); await mounted.settle();
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    click(mounted, "evaluator-next"); await mounted.settle();
    expect(api.evaluators.get).toHaveBeenCalledWith(latest.name);
    expect(html()).toContain("latest answer");
    expect(html()).not.toContain("old answer");
    expect(controls(mounted.tree, "evaluator-name")[0]?.props.disabled).toBe(true);
    change(mounted, "evaluator-json", JSON.stringify(old.judge));
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith({ name: latest.name, judge: old.judge, description: latest.description });
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
  });

  it("refreshes a completed save after selecting another evaluator without replacing that selection", async () => {
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-next"); await mounted.settle();
    const pending = deferred<StudioEvaluatorVersion>();
    const saved: StudioEvaluatorVersion = { ...latest, version: 3 };
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
    expect(spec()).toContain("workflow.status");
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [saved, other], total: 2 });
    pending.resolve(saved); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain("Version 3");
    expect(spec()).toContain("workflow.status");
    expect(spec()).not.toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
  });

  it("keeps the selected historical version when a background save advances the same evaluator", async () => {
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-next"); await mounted.settle();
    const pending = deferred<StudioEvaluatorVersion>();
    const saved: StudioEvaluatorVersion = { ...latest, version: 3, judge: { kind: "output.contains", params: { text: "new version three" } } };
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save");
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(spec()).toContain("old answer");
    const versionReads = vi.mocked(api.evaluators.getVersion).mock.calls.length;
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name, version) => name === other.name ? other : version === 1 ? old : version === 3 ? saved : latest);
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [saved, other], total: 2 });
    pending.resolve(saved); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain("Version 3");
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(spec()).toContain("old answer");
    expect(spec()).not.toContain("new version three");
    expect(api.evaluators.getVersion).toHaveBeenCalledTimes(versionReads);
    // New versions remain reachable without forcing the reader off their chosen history.
    change(mounted, "evaluator-version", "3"); await mounted.settle();
    expect(api.evaluators.getVersion).toHaveBeenLastCalledWith(latest.name, 3);
    expect(spec()).toContain("new version three");
  });

  it("does not clear a newer draft when an earlier save finishes", async () => {
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-next"); await mounted.settle();
    const pending = deferred<StudioEvaluatorVersion>();
    const saved: StudioEvaluatorVersion = { ...latest, version: 3 };
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", "draft-to-keep");
    change(mounted, "evaluator-json", JSON.stringify(old.judge));
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [saved, other], total: 2 });
    pending.resolve(saved); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
    expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe("draft-to-keep");
    expect(html()).toContain("old answer");
    expect(api.evaluators.create).toHaveBeenCalledTimes(1);
  });

  it("does not reload the registry after the sheet unmounts during a save", async () => {
    const mounted = await createForm(); change(mounted, "evaluator-name", "new-check");
    const pending = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save");
    mounted.unmount();
    pending.resolve({ ...other, name: "new-check" }); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenCalledTimes(1);
  });

  it("refreshes the latest spec before starting a new version", async () => {
    const mounted = mount(); await mounted.settle();
    const newer: StudioEvaluatorVersion = { ...latest, version: 3, judge: { kind: "output.contains", params: { text: "newly saved answer" } } };
    vi.mocked(api.evaluators.get).mockResolvedValue(newer);
    click(mounted, "evaluator-next"); await mounted.settle();
    expect(html()).toContain("newly saved answer");
    expect(html()).not.toContain("latest answer");
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledWith({ name: latest.name, judge: newer.judge, description: latest.description });
  });

  it("shows a latest-spec read error without opening a stale version editor", async () => {
    const mounted = mount(); await mounted.settle();
    vi.mocked(api.evaluators.get).mockRejectedValueOnce(new Error("Evaluator no longer exists"));
    click(mounted, "evaluator-next"); await mounted.settle();
    expect(html()).toContain("Evaluator no longer exists");
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it.each(["{", "{}", '{"kind":"not-a-judge"}'])("shows invalid JSON/spec inline without sending %s", async (text) => {
    const mounted = await createForm();
    change(mounted, "evaluator-name", "new-check"); change(mounted, "evaluator-json", text);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(html()).toContain('role="alert"');
    expect(api.evaluators.create).not.toHaveBeenCalled();
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(1);
  });

  it("validates the name before sending", async () => {
    const mounted = await createForm();
    change(mounted, "evaluator-name", "Bad Name"); click(mounted, "evaluator-save"); await mounted.settle();
    expect(html()).toContain('role="alert"');
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it.each([400, 409])("keeps the draft and shows the server's %i error inline, then allows retry", async (status) => {
    const mounted = await createForm();
    change(mounted, "evaluator-name", "new-check");
    change(mounted, "evaluator-json", JSON.stringify(other.judge));
    vi.mocked(api.evaluators.create).mockRejectedValueOnce(new StudioClientError(status, "invalid_evaluator", "This evaluator could not be saved."));
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(html()).toContain("This evaluator could not be saved.");
    expect(html()).toContain('role="alert"');
    expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe("new-check");
    expect(api.evaluators.list).toHaveBeenCalledTimes(1);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledTimes(2);
  });

  it("keeps create actions on a narrow page", async () => {
    h.narrow = true;
    const mounted = mount(); await mounted.settle();
    expect(html()).toContain("answer-check"); expect(spec()).toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(1);
    expect(controls(mounted.tree, "evaluator-next")).toHaveLength(1);
  });

  it.each(["broken"] as const)("keeps list and version browsing but hides create actions on a %s page", async (mode) => {
    h[mode] = true;
    const mounted = mount(); await mounted.settle();
    expect(html()).toContain("answer-check"); expect(spec()).toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(0);
    expect(controls(mounted.tree, "evaluator-next")).toHaveLength(0);
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    expect(spec()).toContain("old answer");
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it("ignores inherited readOnly at the registry props boundary", async () => {
    const props: Parameters<typeof EvaluatorsSheet>[0] = { entryId: "entry", close: h.close };
    Object.setPrototypeOf(props, { readOnly: true });
    expect(Object.hasOwn(props, "readOnly")).toBe(false);
    // JSX spreads copy only own fields. Preserve this prototype on the inner registry's
    // props directly so the regression exercises its read instead of JSX's filtering.
    const PrototypePropsSheet = () => ({ ...EvaluatorsSheet(props), props });
    host = new ActionHost(() => <PrototypePropsSheet />); await host.settle();
    expect(spec()).toContain("latest answer");
    expect(controls(host.tree, "evaluator-new")).toHaveLength(1);
    expect(controls(host.tree, "evaluator-next")).toHaveLength(1);
  });

  it("respects an own readOnly flag even when the props prototype disagrees", async () => {
    const props: Parameters<typeof EvaluatorsSheet>[0] = { entryId: "entry", close: h.close, readOnly: true };
    Object.setPrototypeOf(props, { readOnly: false });
    const PrototypePropsSheet = () => ({ ...EvaluatorsSheet(props), props });
    host = new ActionHost(() => <PrototypePropsSheet />); await host.settle();
    expect(spec()).toContain("latest answer");
    expect(controls(host.tree, "evaluator-new")).toHaveLength(0);
    expect(controls(host.tree, "evaluator-next")).toHaveLength(0);
  });

  it("keeps an open editor and Save when the page becomes narrow", async () => {
    const mounted = await createForm();
    h.narrow = true; mounted.render(); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-save")).toHaveLength(1);
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(1);
    expect(html()).toContain("answer-check");
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it.each(["new evaluator", "new version"] as const)("keeps the exact %s draft through narrow then wide", async (mode) => {
    const mounted = mount(); await mounted.settle();
    click(mounted, mode === "new evaluator" ? "evaluator-new" : "evaluator-next"); await mounted.settle();
    const name = mode === "new evaluator" ? "draft-to-keep" : latest.name;
    if (mode === "new evaluator") change(mounted, "evaluator-name", name);
    const text = ` \n${JSON.stringify(old.judge, null, 4)}\n `;
    change(mounted, "evaluator-json", text);
    h.narrow = true; mounted.render(); await mounted.settle();
    for (const id of mode === "new evaluator" ? ["evaluator-name", "evaluator-save", "evaluator-json"] : ["evaluator-save", "evaluator-json"])
      expect(controls(mounted.tree, id)).toHaveLength(1);
    expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
    if (mode === "new evaluator") expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(name);
    expect(api.evaluators.create).not.toHaveBeenCalled();
    h.narrow = false; mounted.render(); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(name);
    expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith(mode === "new evaluator" ?
      { name, judge: old.judge } : { name, judge: old.judge, description: latest.description });
  });

  it.each(["new evaluator", "new version"] as const)("restores a %s submitted draft when saving fails during a narrow transition", async (mode) => {
    const mounted = mount(); await mounted.settle();
    click(mounted, mode === "new evaluator" ? "evaluator-new" : "evaluator-next"); await mounted.settle();
    const name = mode === "new evaluator" ? "submitted-check" : latest.name;
    if (mode === "new evaluator") change(mounted, "evaluator-name", name);
    const text = ` \n${JSON.stringify(old.judge, null, 4)}\n `;
    change(mounted, "evaluator-json", text);
    const pending = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.create).mockReturnValueOnce(pending.promise);
    click(mounted, "evaluator-save"); await mounted.settle();
    h.narrow = true; mounted.render(); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-save")).toHaveLength(1);
    pending.reject(new StudioClientError(409, "invalid_evaluator", "Keep this draft for retry."));
    await mounted.settle();
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(1);
    expect(html()).toContain("Keep this draft for retry.");
    h.narrow = false; mounted.render(); await mounted.settle();
    expect(html()).toContain("Keep this draft for retry.");
    expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(name);
    expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
    expect(controls(mounted.tree, "evaluator-save")[0]?.props.disabled).toBe(false);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledTimes(2);
    expect(api.evaluators.create).toHaveBeenLastCalledWith(mode === "new evaluator" ?
      { name, judge: old.judge } : { name, judge: old.judge, description: latest.description });
  });

  describe.each(["reconnect", "generation"] as const)("%s refresh", (trigger) => {
    const refreshLoadedData = async (mounted: ActionHost) => {
      if (trigger === "reconnect") {
        h.ready = false; mounted.render(); await mounted.settle();
        h.ready = true; h.epoch += 1;
      } else h.generation += 1;
      mounted.render(); await mounted.settle();
    };

    it.each(["new evaluator", "new version"] as const)("preserves the exact %s draft while refreshing loaded data", async (mode) => {
      const mounted = mount(); await mounted.settle();
      click(mounted, mode === "new evaluator" ? "evaluator-new" : "evaluator-next"); await mounted.settle();
      const name = mode === "new evaluator" ? "recovered-draft" : latest.name;
      if (mode === "new evaluator") change(mounted, "evaluator-name", name);
      const text = ` \n${JSON.stringify(old.judge, null, 4)}\n `;
      change(mounted, "evaluator-json", text);
      const refreshed: StudioEvaluatorVersion = { ...other, version: 2 };
      vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [latest, refreshed], total: 2 });
      await refreshLoadedData(mounted);
      expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(name);
      expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
      expect(api.entry).toHaveBeenCalledTimes(2);
      expect(api.evaluators.list).toHaveBeenCalledTimes(2);
      expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[1])).toContain("Version 2");
      if (mode === "new version") expect(api.evaluators.get).toHaveBeenCalledTimes(2);
      expect(api.evaluators.create).not.toHaveBeenCalled();
      click(mounted, "evaluator-save"); await mounted.settle();
      expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith(mode === "new evaluator" ?
        { name, judge: old.judge } : { name, judge: old.judge, description: latest.description });
    });

    it.each(["new evaluator", "new version"] as const)("preserves a pending %s save, its failure and retry after recovery", async (mode) => {
      const mounted = mount(); await mounted.settle();
      click(mounted, mode === "new evaluator" ? "evaluator-new" : "evaluator-next"); await mounted.settle();
      const name = mode === "new evaluator" ? "recovered-save" : latest.name;
      if (mode === "new evaluator") change(mounted, "evaluator-name", name);
      const text = ` \n${JSON.stringify(old.judge, null, 4)}\n `;
      change(mounted, "evaluator-json", text);
      const pending = deferred<StudioEvaluatorVersion>();
      vi.mocked(api.evaluators.create).mockReturnValueOnce(pending.promise);
      click(mounted, "evaluator-save"); await mounted.settle();
      // A failed background seed refresh must not replace an already-open editor either.
      vi.mocked(api.evaluators.get).mockRejectedValueOnce(new Error("Latest spec temporarily unavailable"));
      await refreshLoadedData(mounted);
      expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(name);
      expect(controls(mounted.tree, "evaluator-submitted-spec")[0]?.props.children).toBe(text);
      expect(controls(mounted.tree, "evaluator-save")[0]?.props.disabled).toBe(true);
      expect(api.evaluators.create).toHaveBeenCalledTimes(1);
      if (mode === "new version") expect(api.evaluators.get).toHaveBeenCalledTimes(2);
      pending.reject(new StudioClientError(409, "invalid_evaluator", "Save failed across recovery; retry this draft."));
      await mounted.settle();
      expect(html()).toContain("Save failed across recovery; retry this draft.");
      expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
      await refreshLoadedData(mounted);
      expect(html()).toContain("Save failed across recovery; retry this draft.");
      expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(name);
      expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
      expect(controls(mounted.tree, "evaluator-save")[0]?.props.disabled).toBe(false);
      click(mounted, "evaluator-save"); await mounted.settle();
      expect(api.evaluators.create).toHaveBeenCalledTimes(2);
      expect(api.evaluators.create).toHaveBeenLastCalledWith(mode === "new evaluator" ?
        { name, judge: old.judge } : { name, judge: old.judge, description: latest.description });
    });

    it("reloads the selected version spec without remounting the detail", async () => {
      const mounted = mount(); await mounted.settle();
      change(mounted, "evaluator-version", "1"); await mounted.settle();
      expect(spec()).toContain("old answer");
      const refreshed: StudioEvaluatorVersion = { ...old, judge: { kind: "output.contains", params: { text: "refreshed version one" } } };
      vi.mocked(api.evaluators.getVersion).mockResolvedValue(refreshed);
      await refreshLoadedData(mounted);
      expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
      expect(api.evaluators.getVersion).toHaveBeenCalledTimes(3);
      expect(api.evaluators.getVersion).toHaveBeenLastCalledWith(latest.name, 1);
      expect(spec()).toContain("refreshed version one");
    });
  });

  it("replaces the draft owner when the entry identity changes", async () => {
    let entryId = "entry";
    host = new ActionHost(() => <EvaluatorsSheet entryId={entryId} close={h.close} />); await host.settle();
    click(host, "evaluator-new");
    change(host, "evaluator-name", "previous-entry-draft");
    change(host, "evaluator-json", JSON.stringify(old.judge));
    entryId = "different-entry"; host.render(); await host.settle();
    expect(api.entry).toHaveBeenLastCalledWith("different-entry");
    expect(controls(host.tree, "evaluator-name")).toHaveLength(0);
    click(host, "evaluator-new"); await host.settle();
    expect(controls(host.tree, "evaluator-name")[0]?.props.value).toBe("");
    expect(html()).not.toContain("old answer");
  });

  it("retains loaded content without create actions after losing the connection", async () => {
    const mounted = mount(); await mounted.settle();
    h.ready = false; mounted.render();
    expect(html()).toContain("answer-check"); expect(spec()).toContain("latest answer");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(0);
    expect(controls(mounted.tree, "evaluator-next")).toHaveLength(0);
  });

  it("waits for the entry before enabling create", async () => {
    const pending = deferred<StudioEntry>();
    vi.mocked(api.entry).mockReturnValue(pending.promise);
    const mounted = mount(); await mounted.settle();
    expect(html()).toContain("answer-check");
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(0);
    pending.resolve(entry()); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-new")).toHaveLength(1);
  });

  it("shows list and version failures without claiming the registry is empty", async () => {
    vi.mocked(api.evaluators.list).mockRejectedValueOnce(new Error("Registry unavailable"));
    const mounted = mount(); await mounted.settle();
    expect(html()).toContain("Registry unavailable");
    expect(html()).not.toContain("No evaluators yet.");
    expect(html()).toContain('role="alert"');
  });

  it("shows a missing historical version inline instead of retaining the previous spec", async () => {
    const mounted = mount(); await mounted.settle();
    vi.mocked(api.evaluators.getVersion).mockRejectedValueOnce(new Error("Version not found"));
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    expect(html()).toContain("Version not found");
    expect(spec()).not.toContain("latest answer");
  });

  it.each(["new evaluator", "new version"] as const)("replaces the editor with the submitted text while saving a %s", async (mode) => {
    const mounted = mount(); await mounted.settle();
    click(mounted, mode === "new evaluator" ? "evaluator-new" : "evaluator-next"); await mounted.settle();
    if (mode === "new evaluator") change(mounted, "evaluator-name", "new-check");
    const submitted = ` \n${JSON.stringify(old.judge, null, 4)}\n `;
    change(mounted, "evaluator-json", submitted);
    const pending = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith(mode === "new evaluator" ?
      { name: "new-check", judge: old.judge } : { name: latest.name, judge: old.judge, description: latest.description });
    // A disabled fieldset is insufficient for CodeMirror's contenteditable: remove the editor itself.
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
    const snapshot = controls(mounted.tree, "evaluator-submitted-spec");
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]?.type).toBe("pre");
    expect(snapshot[0]?.props.children).toBe(submitted);
    expect(controls(mounted.tree, "evaluator-save")[0]?.props.disabled).toBe(true);
    pending.resolve({ ...old, name: mode === "new evaluator" ? "new-check" : latest.name, version: mode === "new evaluator" ? 1 : 3 });
    await mounted.settle();
    expect(controls(mounted.tree, "evaluator-submitted-spec")).toHaveLength(0);
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
  });

  it.each(["new evaluator", "new version"] as const)("restores the exact submitted text to an editable %s after a failed save", async (mode) => {
    const mounted = mount(); await mounted.settle();
    click(mounted, mode === "new evaluator" ? "evaluator-new" : "evaluator-next"); await mounted.settle();
    if (mode === "new evaluator") change(mounted, "evaluator-name", "new-check");
    const submitted = ` \n${JSON.stringify(old.judge, null, 4)}\n `;
    change(mounted, "evaluator-json", submitted);
    const pending = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.create).mockReturnValueOnce(pending.promise);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
    expect(controls(mounted.tree, "evaluator-submitted-spec")[0]?.props.children).toBe(submitted);
    pending.reject(new StudioClientError(409, "invalid_evaluator", "This evaluator could not be saved."));
    await mounted.settle();
    expect(html()).toContain("This evaluator could not be saved.");
    expect(controls(mounted.tree, "evaluator-submitted-spec")).toHaveLength(0);
    const editor = controls(mounted.tree, "evaluator-json");
    expect(editor).toHaveLength(1);
    expect(editor[0]?.props).toMatchObject({ defaultValue: submitted });
    expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe(mode === "new evaluator" ? "new-check" : latest.name);
    expect(controls(mounted.tree, "evaluator-save")[0]?.props.disabled).toBe(false);
    change(mounted, "evaluator-json", JSON.stringify(other.judge));
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledTimes(2);
    expect(api.evaluators.create).toHaveBeenLastCalledWith(mode === "new evaluator" ?
      { name: "new-check", judge: other.judge } : { name: latest.name, judge: other.judge, description: latest.description });
  });

  it("prevents duplicate submissions while a save is pending", async () => {
    const mounted = await createForm(); change(mounted, "evaluator-name", "new-check");
    const pending = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save"); click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledTimes(1);
    expect(controls(mounted.tree, "evaluator-save")[0]?.props.disabled).toBe(true);
    pending.resolve({ ...other, name: "new-check" }); await mounted.settle();
  });

  it("can cancel a draft without writing", async () => {
    const mounted = await createForm(); click(mounted, "evaluator-cancel");
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
    expect(api.evaluators.create).not.toHaveBeenCalled();
  });

  it("pages through the registry rather than silently omitting later evaluators", async () => {
    vi.mocked(api.evaluators.list).mockResolvedValueOnce({ evaluators: [latest], total: 101 }).mockResolvedValueOnce({ evaluators: [other], total: 101 });
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluators-more"); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenLastCalledWith({ limit: 100, offset: 100 });
    expect(html()).toContain("run-check");
  });

  it("requires inline confirmation, can keep the evaluator, then deletes and selects the next row", async () => {
    const tail: StudioEvaluatorVersion = { ...other, name: "tail-check" };
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other, latest, tail], total: 3 });
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    click(mounted, "evaluator-delete");
    expect(html()).toContain("Delete answer-check and all its versions?");
    expect(api.evaluators.remove).not.toHaveBeenCalled();
    click(mounted, "evaluator-delete-cancel");
    expect(controls(mounted.tree, "evaluator-delete-confirm")).toHaveLength(0);
    expect(api.evaluators.remove).not.toHaveBeenCalled();
    click(mounted, "evaluator-delete");
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other, tail], total: 2 });
    vi.mocked(api.evaluators.getVersion).mockResolvedValue(tail);
    click(mounted, "evaluator-delete-confirm"); await mounted.settle();
    expect(api.evaluators.remove).toHaveBeenCalledExactlyOnceWith(latest.name);
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
    expect(html()).not.toContain("answer-check");
    expect(api.evaluators.getVersion).toHaveBeenLastCalledWith(tail.name, tail.version);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[1])).toContain('aria-pressed="true"');
  });

  it("shows evaluator_not_found inline and allows a confirmed retry", async () => {
    vi.mocked(api.evaluators.remove).mockRejectedValueOnce(new StudioClientError(404, "evaluator_not_found", "Evaluator no longer exists."));
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm"); await mounted.settle();
    expect(html()).toContain("Evaluator no longer exists.");
    expect(html()).toContain('role="alert"');
    expect(api.evaluators.list).toHaveBeenCalledTimes(1);
    expect(controls(mounted.tree, "evaluator-delete-confirm")[0]?.props.disabled).toBe(false);
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other], total: 1 });
    click(mounted, "evaluator-delete-confirm"); await mounted.settle();
    expect(api.evaluators.remove).toHaveBeenCalledTimes(2);
    expect(html()).not.toContain("Evaluator no longer exists.");
    expect(spec()).toContain("workflow.status");
  });

  it("prevents duplicate deletes while pending and shows an empty registry after deleting its final row", async () => {
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [latest], total: 1 });
    const pending = deferred<StudioEvaluatorDeleted>();
    vi.mocked(api.evaluators.remove).mockReturnValue(pending.promise);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm"); click(mounted, "evaluator-delete-confirm");
    expect(api.evaluators.remove).toHaveBeenCalledTimes(1);
    expect(controls(mounted.tree, "evaluator-delete-confirm")[0]?.props.disabled).toBe(true);
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [], total: 0 });
    pending.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    expect(html()).toContain("No evaluators yet.");
    expect(controls(mounted.tree, "evaluator-version")).toHaveLength(0);
  });

  it("returns to the previous page when deleting the only evaluator on the last page", async () => {
    vi.mocked(api.evaluators.list).mockImplementation(async (query) => ({ evaluators: query?.offset === 100 ? [other] : [latest], total: 101 }));
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluators-more"); await mounted.settle();
    click(mounted, "evaluator-delete");
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [latest], total: 100 });
    click(mounted, "evaluator-delete-confirm"); await mounted.settle();
    expect(api.evaluators.remove).toHaveBeenCalledExactlyOnceWith(other.name);
    expect(api.evaluators.list).toHaveBeenLastCalledWith({ limit: 100, offset: 0 });
    expect(spec()).toContain("latest answer");
    expect(html()).not.toContain("Previous evaluators");
  });

  it("moves off an evaluator whose delete finishes after its detail was reopened", async () => {
    const pending = deferred<StudioEvaluatorDeleted>();
    vi.mocked(api.evaluators.remove).mockReturnValue(pending.promise);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other], total: 1 });
    pending.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    expect(html()).not.toContain("answer-check");
    expect(spec()).toContain("workflow.status");
  });

  it.each(["before", "after"] as const)("keeps a recreated evaluator selectable when its save refresh arrives %s the earlier delete response", async (refreshTiming) => {
    const pendingDelete = deferred<StudioEvaluatorDeleted>();
    const pendingCreate = deferred<StudioEvaluatorVersion>();
    const saveRefresh = deferred<Awaited<ReturnType<typeof api.evaluators.list>>>();
    const recreated: StudioEvaluatorVersion = { ...old, createdAt: "2026-11-17T00:00:00Z",
      judge: { kind: "output.contains", params: { text: "recreated answer" } } };
    const refreshed = { evaluators: [recreated, other], total: 2 } satisfies Awaited<ReturnType<typeof api.evaluators.list>>;
    vi.mocked(api.evaluators.remove).mockReturnValueOnce(pendingDelete.promise);
    vi.mocked(api.evaluators.create).mockReturnValueOnce(pendingCreate.promise);
    const mounted = mount(); await mounted.settle();
    expect(spec()).toContain("latest answer");
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    expect(api.evaluators.remove).toHaveBeenCalledExactlyOnceWith(latest.name);

    // The deletion has reached the server, but its response is still pending when the name is reused.
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", recreated.name);
    change(mounted, "evaluator-json", JSON.stringify(recreated.judge));
    click(mounted, "evaluator-save");
    expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith({ name: recreated.name, judge: recreated.judge });
    vi.mocked(api.evaluators.list).mockReturnValueOnce(saveRefresh.promise).mockResolvedValue(refreshed);
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name, version) => {
      if (name === other.name) return other;
      if (version === recreated.version) return recreated;
      throw new StudioClientError(404, "evaluator_not_found", "This version was deleted.");
    });
    pendingCreate.resolve(recreated); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenCalledTimes(2);
    expect(controls(mounted.tree, "evaluator-json")).toHaveLength(0);
    if (refreshTiming === "before") { saveRefresh.resolve(refreshed); await mounted.settle(); }

    pendingDelete.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    if (refreshTiming === "after") { saveRefresh.resolve(refreshed); await mounted.settle(); }
    expect(controls(mounted.tree, "evaluator-choice")).toHaveLength(2);
    const recreatedRow = renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0]);
    expect(recreatedRow).toContain(recreated.name);
    expect(recreatedRow).toContain("Version 1");
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(spec()).toContain("recreated answer");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    expect(spec()).toContain("workflow.status");
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    expect(spec()).toContain("recreated answer");
    expect(spec()).not.toContain("latest answer");
    expect(spec()).not.toContain("old answer");
    expect(api.evaluators.getVersion).toHaveBeenLastCalledWith(recreated.name, recreated.version);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain('aria-pressed="true"');
  });

  it.each([2, 1] as const)("loads only the recreated history after reselecting the old row and viewing v%i while saving", async (viewedVersion) => {
    const pendingDelete = deferred<StudioEvaluatorDeleted>(), pendingCreate = deferred<StudioEvaluatorVersion>();
    const recreated: StudioEvaluatorVersion = { ...old, createdAt: "2026-11-17T00:00:00Z",
      judge: { kind: "output.contains", params: { text: "recreated answer" } } };
    vi.mocked(api.evaluators.remove).mockReturnValueOnce(pendingDelete.promise);
    vi.mocked(api.evaluators.create).mockReturnValueOnce(pendingCreate.promise);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", recreated.name);
    change(mounted, "evaluator-json", JSON.stringify(recreated.judge));
    click(mounted, "evaluator-save");
    expect(api.evaluators.create).toHaveBeenCalledExactlyOnceWith({ name: recreated.name, judge: recreated.judge });
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    change(mounted, "evaluator-version", String(viewedVersion)); await mounted.settle();
    expect(spec()).toContain(viewedVersion === 1 ? "old answer" : "latest answer");
    const reads = vi.mocked(api.evaluators.getVersion).mock.calls.length;
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [recreated, other], total: 2 });
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name, version) => {
      if (name === other.name) return other;
      if (version === 1) return recreated;
      throw new StudioClientError(404, "evaluator_not_found", "This version was deleted.");
    });
    pendingCreate.resolve(recreated); await mounted.settle();
    expect(spec()).toContain("recreated answer");
    expect(spec()).not.toContain("old answer");
    expect(spec()).not.toContain("latest answer");
    expect(api.evaluators.getVersion).toHaveBeenCalledTimes(reads + 1);
    expect(api.evaluators.getVersion).toHaveBeenLastCalledWith(recreated.name, 1);
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-version")[0])).not.toContain("Version 2");
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain('aria-pressed="true"');
    pendingDelete.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    expect(spec()).toContain("recreated answer");
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(controls(mounted.tree, "evaluator-choice")).toHaveLength(2);
  });

  it("keeps the newer saved history when an earlier recreation response arrives last, then allows another recreation", async () => {
    const pendingCreate = deferred<StudioEvaluatorVersion>();
    const recreated: StudioEvaluatorVersion = { ...old, judge: { kind: "output.contains", params: { text: "first recreated answer" } } };
    const advanced: StudioEvaluatorVersion = { ...recreated, version: 2, judge: { kind: "output.contains", params: { text: "second recreated answer" } } };
    const restarted: StudioEvaluatorVersion = { ...recreated, judge: { kind: "output.contains", params: { text: "another recreated history" } } };
    vi.mocked(api.evaluators.create).mockReturnValueOnce(pendingCreate.promise).mockResolvedValueOnce(advanced);
    const mounted = mount(); await mounted.settle();
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other], total: 1 });
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm"); await mounted.settle();
    expect(api.evaluators.remove).toHaveBeenCalledExactlyOnceWith(latest.name);
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", recreated.name);
    change(mounted, "evaluator-json", JSON.stringify(recreated.judge));
    click(mounted, "evaluator-save");
    // The server stored v1, but its response is delayed while another spec becomes v2.
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", advanced.name);
    change(mounted, "evaluator-json", JSON.stringify(advanced.judge));
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [advanced, other], total: 2 });
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name, version) => name === other.name ? other : version === 1 ? recreated : advanced);
    click(mounted, "evaluator-save"); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenNthCalledWith(1, { name: recreated.name, judge: recreated.judge });
    expect(api.evaluators.create).toHaveBeenNthCalledWith(2, { name: advanced.name, judge: advanced.judge });
    expect(api.evaluators.list).toHaveBeenCalledTimes(3);
    expect(spec()).toContain("second recreated answer");
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(2);
    const reads = vi.mocked(api.evaluators.getVersion).mock.calls.length;
    const refresh = deferred<Awaited<ReturnType<typeof api.evaluators.list>>>();
    vi.mocked(api.evaluators.list).mockReturnValueOnce(refresh.promise);
    pendingCreate.resolve(recreated); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(2);
    expect(spec()).toContain("second recreated answer");
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain("Version 2");
    expect(api.evaluators.getVersion).toHaveBeenCalledTimes(reads);
    refresh.resolve({ evaluators: [advanced, other], total: 2 }); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(2);
    expect(spec()).toContain("second recreated answer");
    expect(api.evaluators.getVersion).toHaveBeenCalledTimes(reads);

    // A later deletion and recreation must still replace the previously viewed v2 history.
    const pendingDelete = deferred<StudioEvaluatorDeleted>(), nextCreate = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.remove).mockReturnValueOnce(pendingDelete.promise);
    vi.mocked(api.evaluators.create).mockReturnValueOnce(nextCreate.promise);
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", restarted.name);
    change(mounted, "evaluator-json", JSON.stringify(restarted.judge));
    click(mounted, "evaluator-save");
    click(mounted, "evaluator-choice", 0); await mounted.settle();
    expect(spec()).toContain("second recreated answer");
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [restarted, other], total: 2 });
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name) => name === other.name ? other : restarted);
    nextCreate.resolve(restarted); await mounted.settle();
    pendingDelete.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-version")[0])).not.toContain("Version 2");
    expect(spec()).toContain("another recreated history");
    expect(spec()).not.toContain("second recreated answer");
  });

  it.each(["selection", "draft"] as const)("keeps a newer %s when a same-name recreation finishes saving", async (mode) => {
    const pendingDelete = deferred<StudioEvaluatorDeleted>(), pendingCreate = deferred<StudioEvaluatorVersion>();
    const recreated: StudioEvaluatorVersion = { ...old, createdAt: "2026-11-17T00:00:00Z",
      judge: { kind: "output.contains", params: { text: "recreated answer" } } };
    vi.mocked(api.evaluators.remove).mockReturnValueOnce(pendingDelete.promise);
    vi.mocked(api.evaluators.create).mockReturnValueOnce(pendingCreate.promise);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    click(mounted, "evaluator-new");
    change(mounted, "evaluator-name", recreated.name);
    change(mounted, "evaluator-json", JSON.stringify(recreated.judge));
    click(mounted, "evaluator-save");
    click(mounted, "evaluator-choice", mode === "selection" ? 1 : 0); await mounted.settle();
    const text = ` \n${JSON.stringify(other.judge, null, 4)}\n `;
    if (mode === "draft") {
      click(mounted, "evaluator-new");
      change(mounted, "evaluator-name", "draft-to-keep"); change(mounted, "evaluator-json", text);
    }
    const reads = vi.mocked(api.evaluators.getVersion).mock.calls.length;
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [recreated, other], total: 2 });
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name) => name === other.name ? other : recreated);
    pendingCreate.resolve(recreated); await mounted.settle();
    pendingDelete.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    expect(api.evaluators.create).toHaveBeenCalledTimes(1);
    expect(api.evaluators.getVersion).toHaveBeenCalledTimes(reads);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain("Version 1");
    if (mode === "selection") {
      expect(spec()).toContain("workflow.status");
      expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[1])).toContain('aria-pressed="true"');
    } else {
      expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe("draft-to-keep");
      expect(controls(mounted.tree, "evaluator-json")[0]?.props).toMatchObject({ defaultValue: text });
      click(mounted, "evaluator-cancel"); await mounted.settle();
      expect(spec()).toContain("recreated answer");
      expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    }
  });

  it("shows no evaluator detail after two staggered deletes empty the registry", async () => {
    const first = deferred<StudioEvaluatorDeleted>(), second = deferred<StudioEvaluatorDeleted>();
    vi.mocked(api.evaluators.remove).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    expect(api.evaluators.remove).toHaveBeenNthCalledWith(2, other.name);
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other], total: 1 });
    first.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [], total: 0 });
    second.resolve({ protocol: 1, evaluator: other.name, versions: 1 }); await mounted.settle();
    expect(html()).toContain("No evaluators yet.");
    expect(controls(mounted.tree, "evaluator-version")).toHaveLength(0);
  });

  it.each(["selection", "draft", "closed"] as const)("keeps a newer %s when a background delete finishes", async (mode) => {
    const pending = deferred<StudioEvaluatorDeleted>();
    vi.mocked(api.evaluators.remove).mockReturnValue(pending.promise);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-delete"); click(mounted, "evaluator-delete-confirm");
    if (mode === "closed") mounted.unmount();
    else if (mode === "selection") { click(mounted, "evaluator-choice", 1); await mounted.settle(); }
    else { click(mounted, "evaluator-new"); change(mounted, "evaluator-name", "keep-my-draft"); }
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: [other], total: 1 });
    pending.resolve({ protocol: 1, evaluator: latest.name, versions: 2 }); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenCalledTimes(mode === "closed" ? 1 : 2);
    if (mode === "selection") expect(spec()).toContain("workflow.status");
    if (mode === "draft") expect(controls(mounted.tree, "evaluator-name")[0]?.props.value).toBe("keep-my-draft");
  });

  it.each(["broken", "disconnected", "readOnly"] as const)("offers no delete or confirmation on a %s page", async (mode) => {
    let readOnly = false;
    host = new ActionHost(() => <EvaluatorsSheet entryId="entry" close={h.close} readOnly={readOnly} />); await host.settle();
    click(host, "evaluator-delete");
    if (mode === "readOnly") readOnly = true;
    else if (mode === "disconnected") h.ready = false;
    else h[mode] = true;
    if (mode === "broken") h.generation += 1;
    host.render(); await host.settle();
    for (const id of ["evaluator-delete", "evaluator-delete-confirm", "evaluator-delete-cancel"]) expect(controls(host.tree, id)).toHaveLength(0);
    expect(api.evaluators.remove).not.toHaveBeenCalled();
  });

  it("keeps the delete confirmation when the page becomes narrow", async () => {
    host = new ActionHost(() => <EvaluatorsSheet entryId="entry" close={h.close} />); await host.settle();
    click(host, "evaluator-delete");
    h.narrow = true; host.render(); await host.settle();
    for (const id of ["evaluator-delete-confirm", "evaluator-delete-cancel"]) expect(controls(host.tree, id)).toHaveLength(1);
  });

  it("shows only experiments pinned to the selected name and version, loading once per sheet open", async () => {
    const first = experiment("old", [{ ...old.judge, source: { name: latest.name, version: 1 } }]);
    const current = experiment("current", [{ ...latest.judge, source: { name: latest.name, version: 2 } }, { ...latest.judge, source: { name: latest.name, version: 2 } }]);
    const unrelated = experiment("other", [{ ...other.judge, source: { name: other.name, version: 2 } }]);
    const inline = experiment("inline", [latest.judge]);
    storedExperiments([first, current, unrelated, inline]);
    const mounted = mount(); await mounted.settle();
    expect(usage()).toContain("Used by experiments");
    expect(usage()).toContain("Experiment current");
    expect(usage().match(/Experiment current/g)).toHaveLength(1);
    for (const name of ["old", "other", "inline"]) expect(usage()).not.toContain(`Experiment ${name}`);
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    expect(usage()).toContain("Experiment old"); expect(usage()).not.toContain("Experiment current");
    click(mounted, "evaluator-choice", 1); await mounted.settle();
    expect(usage()).toContain("Not used by any experiment");
    click(mounted, "evaluator-new"); click(mounted, "evaluator-cancel"); await mounted.settle();
    expect(api.experiments).toHaveBeenCalledTimes(1);
    expect(api.experiment).toHaveBeenCalledTimes(4);
    h.ready = false; mounted.render(); await mounted.settle();
    h.ready = true; h.epoch += 1; mounted.render(); await mounted.settle();
    expect(api.experiments).toHaveBeenCalledTimes(1);
    expect(api.experiment).toHaveBeenCalledTimes(4);
    mounted.unmount(); const reopened = mount(); await reopened.settle();
    expect(api.experiments).toHaveBeenCalledTimes(2);
  });

  it("shows experiment usage on read-only pages", async () => {
    storedExperiments([experiment("read-only", [{ ...latest.judge, source: { name: latest.name, version: 2 } }])]);
    host = new ActionHost(() => <EvaluatorsSheet entryId="entry" close={h.close} readOnly />); await host.settle();
    expect(usage()).toContain("Experiment read-only");
    expect(controls(host.tree, "evaluator-delete")).toHaveLength(0);
  });

  it.each(["source", "name", "version"] as const)("ignores inherited evaluator provenance %s", async (field) => {
    const source = { name: latest.name, version: latest.version };
    const judge: StudioExperiment["evaluators"][number] = field === "source" ? { ...latest.judge } : { ...latest.judge, source };
    if (field === "source") Object.setPrototypeOf(judge, { source });
    else { Reflect.deleteProperty(source, field); Object.setPrototypeOf(source, { [field]: field === "name" ? latest.name : latest.version }); }
    storedExperiments([experiment("inherited", [judge])]);
    const mounted = mount(); await mounted.settle();
    expect(usage()).toContain("Not used by any experiment");
    expect(usage()).not.toContain("Experiment inherited");
  });

  it.each(["list", "detail"] as const)("shows a failed experiment %s read instead of claiming no usage", async (stage) => {
    if (stage === "list") vi.mocked(api.experiments).mockRejectedValue(new Error("Usage unavailable"));
    else {
      storedExperiments([experiment("failed", [])]);
      vi.mocked(api.experiment).mockRejectedValue(new Error("Usage unavailable"));
    }
    const mounted = mount(); await mounted.settle();
    expect(usage()).toContain("Usage unavailable"); expect(usage()).toContain('role="alert"');
    expect(usage()).not.toContain("Not used by any experiment");
    expect(spec()).toContain("latest answer");
  });

  it("keeps page two and its viewed historical version when a background save finishes", async () => {
    const pageTwo: StudioEvaluatorVersion = { ...other, version: 2 };
    vi.mocked(api.evaluators.list).mockImplementation(async (query) => ({ evaluators: query?.offset === 100 ? [pageTwo] : [latest], total: 101 }));
    vi.mocked(api.evaluators.getVersion).mockImplementation(async (name, version) => name === other.name ? (version === 1 ? other : pageTwo) : latest);
    const mounted = mount(); await mounted.settle();
    click(mounted, "evaluator-next"); await mounted.settle();
    const pending = deferred<StudioEvaluatorVersion>();
    vi.mocked(api.evaluators.create).mockReturnValue(pending.promise);
    click(mounted, "evaluator-save"); click(mounted, "evaluators-more"); await mounted.settle();
    change(mounted, "evaluator-version", "1"); await mounted.settle();
    const reads = vi.mocked(api.evaluators.getVersion).mock.calls.length;
    pending.resolve({ ...latest, version: 3 }); await mounted.settle();
    expect(api.evaluators.list).toHaveBeenLastCalledWith({ limit: 100, offset: 100 });
    expect(controls(mounted.tree, "evaluator-choice")).toHaveLength(1);
    expect(renderToStaticMarkup(controls(mounted.tree, "evaluator-choice")[0])).toContain("run-check");
    expect(html()).toContain("Previous evaluators");
    expect(controls(mounted.tree, "evaluator-version")[0]?.props.value).toBe(1);
    expect(spec()).toContain("workflow.status");
    expect(api.evaluators.getVersion).toHaveBeenCalledTimes(reads);
    expect(api.experiments).toHaveBeenCalledTimes(1);
  });

  it("closes through the sheet close action", async () => {
    const mounted = mount(); await mounted.settle(); click(mounted, "evaluators-close");
    expect(h.close).toHaveBeenCalledTimes(1);
  });
});
