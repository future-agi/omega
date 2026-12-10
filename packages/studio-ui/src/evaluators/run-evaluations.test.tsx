import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunEvaluation, type StudioRunEvaluationList } from "@omega/studio-protocol/client";
import { ActionHost, controls, deferred } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const gate = vi.hoisted(() => ({ ready: true, epoch: 0 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: gate.epoch, gate: { kind: gate.ready ? "ready" : "unreachable" } }) }));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const record = (version: number, runId = "A"): StudioRunEvaluation => ({
  protocol: "studio-run-evaluations/1", id: `evaluation-${runId}-${version}`, runId,
  createdAt: `2026-11-1${version}T00:00:00Z`, score: version === 1 ? 0 : 1, passed: version === 2,
  evaluators: [{ id: "answer", kind: "output.contains", params: { text: `pinned-v${version}` }, source: { name: "deleted-check", version } }],
  judges: [{ id: "answer", kind: "output.contains", score: version === 1 ? 0 : 1, passed: version === 2, required: true, weight: 1, reason: `reason-${runId}-${version}` }]
});
const list = (...evaluations: StudioRunEvaluation[]): StudioRunEvaluationList => ({ protocol: "studio-run-evaluations/1", evaluations });
let host: ActionHost | undefined;
let target = "A";
async function mount() {
  const { RunEvaluations } = await import("./RunEvaluations.js");
  host = new ActionHost(() => <RunEvaluations runId={target} />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => {
  target = "A"; gate.ready = true; gate.epoch = 0;
  vi.spyOn(api.runs, "listEvaluations").mockResolvedValue(list(record(1), record(2)));
  vi.spyOn(api.runs, "evaluate").mockRejectedValue(new Error("Unexpected write"));
  vi.spyOn(api, "run").mockRejectedValue(new Error("Unexpected run start"));
  vi.spyOn(api, "rerun").mockRejectedValue(new Error("Unexpected rerun"));
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [], total: 0 });
  vi.spyOn(api.evaluators, "get").mockRejectedValue(new Error("Deleted evaluator"));
  vi.spyOn(api.evaluators, "getVersion").mockRejectedValue(new Error("Deleted evaluator"));
});
afterEach(() => {
  host?.unmount(); host = undefined;
  for (const method of [api.runs.evaluate, api.run, api.rerun, api.evaluators.list, api.evaluators.get, api.evaluators.getVersion]) expect(method).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});
describe("saved run evaluations", () => {
  it("shows v2 before v1 with pinned provenance despite a deleted registry entry, without actions", async () => {
    const mounted = await mount(); await mounted.settle();
    const rows = controls(mounted.tree, "run-evaluation").map((row) => renderToStaticMarkup(row));
    expect(rows).toHaveLength(2);
    for (const [index, version] of [2, 1].entries()) {
      for (const text of [`evaluation-A-${version}`, `Version ${version}`, "deleted-check", "answer", "output.contains", `reason-A-${version}`, `pinned-v${version}`, `2026-11-1${version}T00:00:00Z`, version === 2 ? "Passed" : "Failed", `Score: ${version === 2 ? 1 : 0}`]) expect(rows[index]).toContain(text);
    }
    expect(html()).toContain("Quality results, separate from the chain check of the run record.");
    expect(html()).not.toContain("<button");
    expect(api.runs.listEvaluations).toHaveBeenCalledExactlyOnceWith("A");
  });
  it("distinguishes loading from an empty saved history", async () => {
    const pending = deferred<StudioRunEvaluationList>();
    vi.mocked(api.runs.listEvaluations).mockReturnValue(pending.promise);
    const mounted = await mount();
    expect(html()).toContain("Loading saved evaluations");
    expect(html()).not.toContain("No saved evaluations");
    pending.resolve(list()); await mounted.settle();
    expect(html()).toContain("No saved evaluations for this run.");
    expect(html()).not.toContain("Loading saved evaluations");
  });
  it("shows read errors rather than claiming an empty history", async () => {
    vi.mocked(api.runs.listEvaluations).mockRejectedValue(new Error("Evaluation history unavailable"));
    const mounted = await mount(); await mounted.settle();
    expect(html()).toContain('role="alert"');
    expect(html()).toContain("Evaluation history unavailable");
    expect(html()).not.toContain("No saved evaluations");
  });
  it("reloads a failed history when the same connection recovers", async () => {
    vi.mocked(api.runs.listEvaluations).mockRejectedValueOnce(new Error("Server unavailable"));
    const mounted = await mount(); await mounted.settle();
    expect(html()).toContain("Server unavailable");
    gate.ready = false; mounted.render(); await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(1);
    gate.ready = true; gate.epoch += 1; mounted.render(); await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledTimes(2);
    expect(html()).toContain("reason-A-2"); expect(html()).not.toContain("Server unavailable");
  });
  it("waits for a ready connection before reading saved evaluations", async () => {
    gate.ready = false;
    const mounted = await mount(); await mounted.settle();
    expect(api.runs.listEvaluations).not.toHaveBeenCalled();
    gate.ready = true; mounted.render(); await mounted.settle();
    expect(api.runs.listEvaluations).toHaveBeenCalledExactlyOnceWith("A");
  });
  it("fences a late A response after switching to B", async () => {
    const pending = deferred<StudioRunEvaluationList>();
    vi.mocked(api.runs.listEvaluations).mockImplementation(async (id) => id === "A" ? pending.promise : list(record(2, "B")));
    const mounted = await mount(); target = "B"; mounted.render(); await mounted.settle();
    pending.resolve(list(record(1))); await mounted.settle();
    expect(html()).toContain("reason-B-2"); expect(html()).not.toContain("reason-A-1");
    expect(api.runs.listEvaluations).toHaveBeenNthCalledWith(2, "B");
  });
  it("hides already-loaded A immediately when the target changes to B", async () => {
    const mounted = await mount(); await mounted.settle();
    expect(html()).toContain("reason-A-2");
    vi.mocked(api.runs.listEvaluations).mockReturnValue(deferred<StudioRunEvaluationList>().promise);
    target = "B"; mounted.render();
    expect(html()).not.toContain("reason-A-2"); expect(html()).toContain("Loading saved evaluations");
  });
  it.each(["source", "name", "version"] as const)("ignores inherited provenance %s", async (field) => {
    const source = { name: "forged-source", version: 99 };
    const evaluator: StudioRunEvaluation["evaluators"][number] = field === "source" ? { kind: "output.contains" } : { kind: "output.contains", source };
    if (field === "source") Object.setPrototypeOf(evaluator, { source });
    else { Reflect.deleteProperty(source, field); Object.setPrototypeOf(source, { [field]: field === "name" ? "forged-source" : 99 }); }
    vi.mocked(api.runs.listEvaluations).mockResolvedValue(list({ ...record(1), evaluators: [evaluator] }));
    const mounted = await mount(); await mounted.settle();
    expect(html()).not.toContain("forged-source"); expect(html()).not.toContain("Version 99");
  });
});
