import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioEvaluatorList, StudioEvaluatorVersion, StudioExperiment } from "@omega/studio-protocol/client";
import { ActionHost, type ControlProps } from "../presets/actions.test-helpers.js";
import { datasetsChanged } from "../datasets/useDatasets.js";
import { ExperimentForm } from "./ExperimentForm.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); });
const AT = "2026-11-17T00:00:00.000Z";
const saved = (name = "quality", version = 2, id?: string): StudioEvaluatorVersion => ({
  name, version, createdAt: AT, judge: { kind: "workflow.status", ...(id === undefined ? {} : { id }), params: { status: "succeeded" } }
});
const started: StudioExperiment = {
  protocol: "studio-experiments/1", id: "experiment-one", name: "lanes", dataset: "lanes", entryId: "router", preset: null,
  status: "running", total: 3, done: 0, scored: 0, passed: 0, score: null, createdAt: AT, updatedAt: AT, endedAt: null, problem: null,
  evaluators: [], results: []
};
function setup(rows: readonly StudioEvaluatorVersion[] = [saved()]) {
  const list = vi.fn(async (_options?: Parameters<StudioClient["evaluators"]["list"]>[0]): Promise<StudioEvaluatorList> => ({ evaluators: rows, total: rows.length }));
  const api = {
    evaluators: { list },
    presets: vi.fn(async (entryId: string): ReturnType<StudioClient["presets"]> => ({
      protocol: "studio-presets/1", entryId, presets: [], defaultPresetId: null,
      options: { agents: [], contextSchema: null, nodes: [], problems: [] }
    })),
    startExperiment: vi.fn(async (_request: Parameters<StudioClient["startExperiment"]>[0]): Promise<StudioExperiment> => started)
  } satisfies Pick<StudioClient, "presets" | "startExperiment"> & { evaluators: Pick<StudioClient["evaluators"], "list"> };
  connectionState.connection.call.mockImplementation((call: (client: typeof api) => unknown) => call(api));
  const onStarted = vi.fn();
  const host = new ActionHost(() => <ExperimentForm entryId="router" dataset="lanes" rows={3} onStarted={onStarted} />);
  hosts.push(host);
  return { host, api, onStarted };
}
type Props = ControlProps & { "aria-label"?: string; "data-judge"?: string; checked?: boolean; onSubmit?: (event: { preventDefault(): void }) => void };
function elements(node: ReactNode): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => { if (isValidElement<Props>(child)) found.push(child, ...elements(child.props.children)); });
  return found;
}
function control(host: ActionHost, label: string) {
  const found = elements(host.tree).find((item) => item.props["aria-label"] === label || item.props["data-judge"] === label || item.props["data-testid"] === label);
  expect(found, `control ${label}`).toBeDefined(); return found!;
}
function check(host: ActionHost, label: string, checked = true) {
  control(host, label).props.onChange!({ target: { value: "", checked } }); host.render();
}
function click(host: ActionHost, label: string) {
  control(host, label).props.onClick!(); host.render();
}
async function submit(host: ActionHost) {
  control(host, "experiment-form").props.onSubmit!({ preventDefault() {} }); await host.settle();
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);

describe("Experiment saved checks", () => {
  it("keeps inline checks optional and submits the chosen pinned ref alongside them", async () => {
    const { host, api, onStarted } = setup(); await host.settle();
    check(host, "Saved check quality v2"); await submit(host);
    expect(api.startExperiment).toHaveBeenCalledExactlyOnceWith({ dataset: "lanes", entry: "router", preset: null,
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }, { ref: "quality@2" }] });
    expect(onStarted).toHaveBeenCalledExactlyOnceWith("experiment-one");
  });
  it("supports saved-only and still requires at least one check", async () => {
    const { host, api } = setup(); await host.settle(); check(host, "succeeded", false);
    await submit(host); expect(api.startExperiment).not.toHaveBeenCalled(); expect(html(host)).toContain("Choose at least one check.");
    check(host, "Saved check quality v2"); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toEqual([{ ref: "quality@2" }]);
  });
  it("does not substitute v3 for selected v2 when the registry refreshes", async () => {
    const { host, api } = setup(); await host.settle(); check(host, "Saved check quality v2");
    api.evaluators.list.mockResolvedValue({ evaluators: [saved("quality", 3)], total: 1 });
    datasetsChanged(); await host.settle();
    expect(control(host, "Saved check quality v2").props.checked).toBe(true);
    expect(control(host, "Saved check quality v3").props.checked).toBe(false);
    await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toContainEqual({ ref: "quality@2" });
  });
  it("keeps the chosen version's resolved ID when a newer version changes it", async () => {
    const { host, api } = setup([saved("quality", 2, "workflow.status")]); await host.settle();
    check(host, "Saved check quality v2");
    api.evaluators.list.mockResolvedValue({ evaluators: [saved("quality", 3, "new-id")], total: 1 });
    datasetsChanged(); await host.settle(); await submit(host);
    expect(api.startExperiment).not.toHaveBeenCalled(); expect(html(host)).toContain("same check ID");
    check(host, "succeeded", false); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toEqual([{ ref: "quality@2" }]);
  });
  it("ignores inherited registry judge IDs instead of inventing a collision", async () => {
    const entry = saved(); Object.setPrototypeOf(entry.judge, { id: "workflow.status" });
    const { host, api } = setup([entry]); await host.settle(); check(host, "Saved check quality v2"); await submit(host);
    expect(api.startExperiment).toHaveBeenCalledTimes(1);
  });
  it("validates inline parameters even when a saved check is selected", async () => {
    const { host, api } = setup(); await host.settle(); check(host, "Saved check quality v2");
    check(host, "output-contains"); await submit(host);
    expect(api.startExperiment).not.toHaveBeenCalled(); expect(html(host)).toContain("type a word");
  });
  it("preserves selections on failed refresh and allows retry and removal", async () => {
    const { host, api } = setup(); await host.settle(); check(host, "Saved check quality v2");
    api.evaluators.list.mockRejectedValueOnce(new Error("list unavailable")); datasetsChanged(); await host.settle();
    expect(html(host)).toContain("Could not load saved checks"); expect(control(host, "Saved check quality v2").props.checked).toBe(true);
    await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toContainEqual({ ref: "quality@2" });
    click(host, "saved-checks-refresh"); await host.settle(); check(host, "Saved check quality v2", false);
    expect(control(host, "Saved check quality v2").props.checked).toBe(false);
  });
  it("leaves inline validation and inline-only submission available if listing fails", async () => {
    const { host, api } = setup(); api.evaluators.list.mockRejectedValue(new Error("offline")); datasetsChanged(); await host.settle();
    check(host, "output-contains"); await submit(host); expect(api.startExperiment).not.toHaveBeenCalled();
    expect(html(host)).toContain("type a word"); check(host, "output-contains", false); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toEqual([{ kind: "workflow.status", params: { status: "succeeded" } }]);
  });
  it("makes later names reachable with Load more", async () => {
    const first = Array.from({ length: 20 }, (_, i) => saved(`check-${i}`));
    const { host, api } = setup(first); api.evaluators.list.mockResolvedValueOnce({ evaluators: first, total: 21 });
    datasetsChanged(); await host.settle();
    api.evaluators.list.mockResolvedValue({ evaluators: [...first, saved()], total: 21 });
    click(host, "saved-checks-more"); await host.settle();
    expect(api.evaluators.list).toHaveBeenLastCalledWith({ limit: 40, offset: 0 });
    check(host, "Saved check quality v2"); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toContainEqual({ ref: "quality@2" });
  });
  it("caps the combined inline and saved checks at twenty", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => saved(`check-${i}`));
    const { host, api } = setup(rows); await host.settle();
    for (const row of rows) check(host, `Saved check ${row.name} v2`);
    await submit(host); expect(api.startExperiment).not.toHaveBeenCalled(); expect(html(host)).toContain("at most 20 checks");
    check(host, "succeeded", false); await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].evaluators).toHaveLength(20);
  });
  it.each([
    [saved("quality", 2, "workflow.status")],
    [saved("quality", 2, "shared"), saved("other", 2, "shared")],
    [saved("quality"), saved("other", 2, "quality")]
  ])("reports resolved ID collisions with an actionable deselection message (%j)", async (...rows) => {
    const { host, api } = setup(rows); await host.settle();
    for (const row of rows) check(host, `Saved check ${row.name} v2`);
    await submit(host); expect(api.startExperiment).not.toHaveBeenCalled(); expect(html(host)).toMatch(/same check ID.*Uncheck/);
    check(host, `Saved check ${rows.at(-1)!.name} v2`, false); await submit(host); expect(api.startExperiment).toHaveBeenCalledTimes(1);
  });
});
