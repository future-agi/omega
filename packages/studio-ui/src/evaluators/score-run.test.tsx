import { renderToStaticMarkup } from "react-dom/server";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioEvaluatorVersion, type StudioRunEvaluation, type StudioRunEvaluationList } from "@omega/studio-protocol/client";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const gate = vi.hoisted(() => ({ ready: true, epoch: 0, narrow: false, follow: undefined as (() => void) | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: gate.epoch, gate: { kind: gate.ready ? "ready" : "unreachable" } }) }));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const record = (version: number, runId = "A"): StudioRunEvaluation => ({
  protocol: "studio-run-evaluations/1", id: `evaluation-${runId}-${version}`, runId,
  createdAt: `2026-11-1${version}T00:00:00Z`, score: version === 1 ? 0 : 1, passed: version === 2,
  evaluators: [{ id: "answer", kind: "output.contains", params: { text: `pinned-v${version}` }, source: { name: "contains-answer", version } }],
  judges: [{ id: "answer", kind: "output.contains", score: 1, passed: true, required: true, weight: 1, reason: `reason-${runId}-${version}` }]
});
const list = (...evaluations: StudioRunEvaluation[]): StudioRunEvaluationList => ({ protocol: "studio-run-evaluations/1", evaluations });
const saved = { name: "contains-answer", version: 1, judge: { id: "answer", kind: "output.contains", params: { text: "x" } } } as unknown as StudioEvaluatorVersion;
let host: ActionHost | undefined;
let target = "A";
async function mount(strict = false) {
  const { RunEvaluations } = await import("./RunEvaluations.js");
  const { ScoreRun } = await import("./ScoreRun.js");
  // The same pairing AuditDrawer renders: the saved results read the revision that ScoreRun bumps.
  function Pair() {
    const [revision, setRevision] = useState(0);
    return <><RunEvaluations runId={target} revision={revision} /><ScoreRun runId={target} onScored={() => setRevision((value) => value + 1)} /></>;
  }
  host = new ActionHost(() => strict ? <StrictMode><Pair /></StrictMode> : <Pair />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const offered = () => controls(host!.tree, "score-run").length;
function pick(mounted: ActionHost, checked = true) {
  controls(mounted.tree, "saved-check")[0]!.props.onChange!({ target: { value: "", checked } }); mounted.render();
}
beforeEach(() => {
  target = "A"; gate.ready = true; gate.epoch = 0; gate.narrow = false;
  vi.stubGlobal("window", { matchMedia: () => ({ get matches() { return gate.narrow; }, addEventListener: (_: string, follow: () => void) => { gate.follow = follow; }, removeEventListener: () => undefined }) });
  vi.spyOn(api.runs, "listEvaluations").mockResolvedValue(list(record(1)));
  vi.spyOn(api.runs, "evaluate").mockResolvedValue(record(2));
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [saved], total: 1 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("score a run with a saved check", () => {
  it("offers Score this run only after a check is picked", async () => {
    const mounted = await mount();
    expect(offered()).toBe(0); expect(html()).not.toContain("Score this run");
    pick(mounted);
    expect(offered()).toBe(1); expect(html()).toContain("Score this run");
    expect(controls(mounted.tree, "score-run")[0]!.props.disabled).toBeUndefined();
    pick(mounted, false);
    expect(offered()).toBe(0);
    pick(mounted); gate.ready = false; mounted.render();
    expect(offered()).toBe(0);
    gate.ready = true; gate.narrow = true; gate.follow?.(); mounted.render();
    expect(offered()).toBe(1);
    expect(api.runs.evaluate).not.toHaveBeenCalled();
  });
  it("posts the picked refs to /runs/{id}/evaluations and refreshes saved results", async () => {
    const mounted = await mount();
    expect(html()).toContain("reason-A-1");
    vi.mocked(api.runs.listEvaluations).mockResolvedValue(list(record(1), record(2)));
    pick(mounted); click(mounted, "score-run"); await mounted.settle();
    expect(api.runs.evaluate).toHaveBeenCalledExactlyOnceWith("A", { evaluators: [{ ref: "contains-answer@1" }] });
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(2);
    const rows = controls(mounted.tree, "run-evaluation").map((row) => renderToStaticMarkup(row));
    expect(rows).toHaveLength(2); expect(rows[0]).toContain("evaluation-A-2");
  });
  it("shows the server's 422 text for a reference check", async () => {
    const message = "a run evaluation has no dataset row, so no reference output to compare with";
    vi.mocked(api.runs.evaluate).mockRejectedValue(new Error(message));
    const mounted = await mount();
    pick(mounted); click(mounted, "score-run"); await mounted.settle();
    expect(html()).toContain('role="alert"'); expect(html()).toContain(message);
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(1);
  });
  it("fences a late response after the run changes", async () => {
    const pending = deferred<StudioRunEvaluation>();
    vi.mocked(api.runs.evaluate).mockReturnValue(pending.promise);
    vi.mocked(api.runs.listEvaluations).mockImplementation(async (id) => list(record(1, id)));
    const mounted = await mount(true); // under StrictMode: a render-time reset of the fence is not safe there
    pick(mounted); click(mounted, "score-run");
    target = "B"; mounted.render(); await mounted.settle();
    expect(offered()).toBe(0);
    pending.resolve(record(2)); await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(2);
    expect(html()).not.toContain("evaluation-A-2"); expect(html()).not.toContain('role="alert"');
    const late = deferred<StudioRunEvaluation>();
    vi.mocked(api.runs.evaluate).mockReturnValue(late.promise);
    target = "A"; mounted.render(); await mounted.settle();
    pick(mounted); click(mounted, "score-run");
    target = "B"; mounted.render(); late.reject(new Error("late failure")); await mounted.settle();
    expect(html()).not.toContain("late failure");
  });
  it("ignores an earlier request after returning to the same run", async () => {
    const first = deferred<StudioRunEvaluation>(), second = deferred<StudioRunEvaluation>();
    vi.mocked(api.runs.evaluate).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const mounted = await mount();
    pick(mounted); click(mounted, "score-run");
    target = "B"; mounted.render(); await mounted.settle();
    target = "A"; mounted.render(); await mounted.settle();
    pick(mounted); click(mounted, "score-run");
    expect(api.runs.evaluate).toHaveBeenCalledTimes(2);
    const loads = vi.mocked(api.runs.listEvaluations).mock.calls.length;
    first.resolve(record(2)); await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(loads);
    expect(offered()).toBe(0); expect(html()).toContain("Scoring this run");
    second.resolve(record(2)); await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(loads + 1);
  });
  it("keeps the picks changed while scoring", async () => {
    const pending = deferred<StudioRunEvaluation>();
    vi.mocked(api.runs.evaluate).mockReturnValue(pending.promise);
    const mounted = await mount();
    pick(mounted); click(mounted, "score-run");
    pick(mounted, false);
    pending.resolve(record(2)); await mounted.settle();
    expect(html()).not.toContain('checked=""'); expect(offered()).toBe(0);
  });
  it("a narrow window offers the saved checks and Score this run", async () => {
    gate.narrow = true;
    const mounted = await mount();
    expect(controls(mounted.tree, "saved-check")).toHaveLength(1);
    pick(mounted);
    expect(offered()).toBe(1);
    click(mounted, "score-run"); await mounted.settle();
    expect(api.runs.evaluate).toHaveBeenCalledExactlyOnceWith("A", { evaluators: [{ ref: "contains-answer@1" }] });
  });
  it("shows no saved-check boxes while the connection is not ready", async () => {
    gate.ready = false;
    const mounted = await mount();
    expect(controls(mounted.tree, "saved-check")).toHaveLength(0);
    expect(html()).not.toContain("Saved check");
  });
  it("a second click while scoring sends one POST", async () => {
    const pending = deferred<StudioRunEvaluation>();
    vi.mocked(api.runs.evaluate).mockReturnValue(pending.promise);
    const mounted = await mount();
    pick(mounted);
    const onClick = controls(mounted.tree, "score-run")[0]!.props.onClick!; // both clicks reach the handler before the next commit
    onClick(); onClick();
    mounted.render();
    expect(api.runs.evaluate).toHaveBeenCalledTimes(1);
    pending.resolve(record(2)); await mounted.settle();
    expect(api.runs.evaluate).toHaveBeenCalledTimes(1);
    expect(offered()).toBe(1); // finished: it can be scored again
    click(mounted, "score-run");
    expect(api.runs.evaluate).toHaveBeenCalledTimes(2);
  });
  /** A callback ref on a status or alert line focuses the line when it appears. */
  const focusOn = (mounted: ActionHost, id: string) => {
    const line = controls(mounted.tree, id)[0] as unknown as { ref?: (el: { focus(): void } | null) => void; props: { tabIndex?: number } } | undefined;
    expect(line, `${id} is shown`).toBeDefined();
    const focus = vi.fn();
    expect(typeof line!.ref).toBe("function");
    line!.ref!({ focus });
    return { focus, tabIndex: line!.props.tabIndex };
  };
  it("focus moves to the status line while scoring", async () => {
    const pending = deferred<StudioRunEvaluation>();
    vi.mocked(api.runs.evaluate).mockReturnValue(pending.promise);
    const mounted = await mount();
    pick(mounted); click(mounted, "score-run");
    expect(offered()).toBe(0); // the focused button is gone
    const { focus, tabIndex } = focusOn(mounted, "score-status");
    expect(focus).toHaveBeenCalledTimes(1);
    expect(tabIndex).toBe(-1);
    pending.resolve(record(2)); await mounted.settle();
  });
  it("focus moves to the alert line when scoring fails", async () => {
    vi.mocked(api.runs.evaluate).mockRejectedValue(new Error("boom"));
    const mounted = await mount();
    pick(mounted); click(mounted, "score-run"); await mounted.settle();
    expect(html()).toContain('role="alert"');
    const { focus, tabIndex } = focusOn(mounted, "score-alert");
    expect(focus).toHaveBeenCalledTimes(1);
    expect(tabIndex).toBe(-1);
  });
  it("offers no more than 20 checks", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ ...saved, name: `check-${String(i).padStart(2, "0")}` })) as unknown as StudioEvaluatorVersion[];
    vi.mocked(api.evaluators.list).mockResolvedValue({ evaluators: many, total: 25 });
    const mounted = await mount();
    const boxes = () => controls(mounted.tree, "saved-check");
    expect(boxes().length).toBe(25);
    for (let i = 0; i < 25; i += 1) {
      boxes()[i]!.props.onChange!({ target: { value: "", checked: true } }); mounted.render();
    }
    expect(boxes().filter((box) => (box.props as { checked?: boolean }).checked === true)).toHaveLength(20);
    expect(html()).toContain("Choose at most 20 checks in total. Uncheck a check and try again.");
    click(mounted, "score-run"); await mounted.settle();
    expect(vi.mocked(api.runs.evaluate).mock.calls[0]![1].evaluators).toHaveLength(20);
    // Unchecking one makes room again, and the message goes.
    boxes()[0]!.props.onChange!({ target: { value: "", checked: false } }); mounted.render();
    expect(html()).not.toContain("Choose at most 20 checks in total. Uncheck");
    boxes()[24]!.props.onChange!({ target: { value: "", checked: true } }); mounted.render();
    expect(boxes().filter((box) => (box.props as { checked?: boolean }).checked === true)).toHaveLength(20);
  });
});
