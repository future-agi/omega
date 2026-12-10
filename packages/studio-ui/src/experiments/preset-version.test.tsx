import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioEvaluatorList, StudioExperiment, StudioPreset, StudioPresetVersion } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { ExperimentForm } from "./ExperimentForm.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); });
const AT = "2026-11-17T00:00:00.000Z";
const version = (number: number, id = "careful"): StudioPresetVersion => ({ version: number, config: {}, createdAt: AT, note: null, name: id, description: null, entryId: "router" });
const preset = (id = "careful", activeVersion = 2): StudioPreset => ({
  id, entryId: "router", name: id, description: null, incarnation: `${id}-incarnation`, activeVersion, latestVersion: activeVersion, default: id === "careful",
  createdAt: AT, updatedAt: AT, versions: Array.from({ length: activeVersion }, (_, i) => version(i + 1, id))
});
const started: StudioExperiment = {
  protocol: "studio-experiments/1", id: "experiment-one", name: "examples", dataset: "examples", entryId: "router", preset: null,
  status: "running", total: 3, done: 0, scored: 0, passed: 0, score: null, createdAt: AT, updatedAt: AT, endedAt: null, problem: null,
  evaluators: [], results: []
};
function setup(read: StudioClient["preset"] = async (id) => preset(id)) {
  const api = {
    presets: vi.fn(async (entryId: string): ReturnType<StudioClient["presets"]> => ({
      protocol: "studio-presets/1", entryId, presets: [preset(), preset("quick")], defaultPresetId: "careful",
      options: { agents: [], contextSchema: null, nodes: [], problems: [] }
    })),
    preset: vi.fn(read),
    activatePresetVersion: vi.fn(async (id: string, number: number): ReturnType<StudioClient["activatePresetVersion"]> => preset(id, number)),
    evaluators: { list: vi.fn(async (): Promise<StudioEvaluatorList> => ({ evaluators: [
      { name: "quality", version: 2, createdAt: AT, judge: { kind: "workflow.status", params: { status: "succeeded" } } }
    ], total: 1 })) },
    startExperiment: vi.fn(async (_request: Parameters<StudioClient["startExperiment"]>[0]): Promise<StudioExperiment> => started)
  } satisfies Pick<StudioClient, "presets" | "preset" | "activatePresetVersion" | "startExperiment"> & { evaluators: Pick<StudioClient["evaluators"], "list"> };
  connectionState.connection.call.mockImplementation((call: (client: typeof api) => unknown) => call(api));
  const host = new ActionHost(() => <ExperimentForm entryId="router" dataset="examples" rows={3} onStarted={() => {}} />);
  hosts.push(host);
  return { host, api };
}
type Props = ControlProps & { "aria-label"?: string; onSubmit?: (event: { preventDefault(): void }) => void };
function elements(node: ReactNode): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => { if (isValidElement<Props>(child)) found.push(child, ...elements(child.props.children)); });
  return found;
}
async function submit(host: ActionHost) {
  const form = elements(host.tree).find((item) => item.props["data-testid"] === "experiment-form")!;
  form.props.onSubmit!({ preventDefault() {} }); await host.settle();
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const picker = (host: ActionHost) => controls(host.tree, "experiment-preset-version")[0]!;

describe("Experiment setting versions", () => {
  it("uses the active setting by default without adding a version to the request", async () => {
    const { host, api } = setup(); await host.settle(); await submit(host);
    expect(api.startExperiment).toHaveBeenCalledExactlyOnceWith({ dataset: "examples", entry: "router", preset: { id: "careful" },
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] });
    expect(api.activatePresetVersion).not.toHaveBeenCalled();
  });
  it("lists saved versions and pins v1 without changing the active setting", async () => {
    const { host, api } = setup(); await host.settle();
    expect(api.preset).toHaveBeenCalledWith("careful");
    expect(renderToStaticMarkup(picker(host))).toContain("v1");
    expect(renderToStaticMarkup(picker(host))).toContain("v2");
    change(host, "experiment-preset-version", "1"); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "careful", version: 1 });
    expect(api.activatePresetVersion).not.toHaveBeenCalled();
  });
  it("keeps a pinned version when a refresh brings a newer active version", async () => {
    const { host, api } = setup(); await host.settle(); change(host, "experiment-preset-version", "1");
    api.preset.mockResolvedValue(preset("careful", 3));
    click(host, "experiment-preset-versions-refresh"); await host.settle();
    expect(picker(host).props.value).toBe(1); expect(html(host)).toContain("v3");
    await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "careful", version: 1 });
    expect(api.activatePresetVersion).not.toHaveBeenCalled();
  });
  it("keeps the pinned setting when reconnecting brings a different default", async () => {
    const { host, api } = setup(); await host.settle(); change(host, "experiment-preset-version", "1");
    api.presets.mockResolvedValue({
      protocol: "studio-presets/1", entryId: "router", presets: [preset(), preset("quick")], defaultPresetId: "quick",
      options: { agents: [], contextSchema: null, nodes: [], problems: [] }
    });
    connectionState.epoch += 1; host.render(); await host.settle();
    expect(controls(host.tree, "experiment-preset")[0]!.props.value).toBe("careful");
    await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "careful", version: 1 });
    expect(api.activatePresetVersion).not.toHaveBeenCalled();
  });
  it("keeps the default usable when saved versions cannot be read and lets the person retry", async () => {
    const { host, api } = setup(async () => { throw new Error("offline"); }); await host.settle();
    expect(html(host)).toContain("Could not load agent versions");
    await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "careful" });
    api.preset.mockResolvedValue(preset()); click(host, "experiment-preset-versions-refresh"); await host.settle();
    change(host, "experiment-preset-version", "1"); await submit(host);
    expect(api.startExperiment.mock.calls[1]?.[0].preset).toEqual({ id: "careful", version: 1 });
  });
  it("keeps a pinned version visible after a failed refresh and can return to active", async () => {
    const { host, api } = setup(); await host.settle(); change(host, "experiment-preset-version", "1");
    api.preset.mockRejectedValue(new Error("offline")); click(host, "experiment-preset-versions-refresh"); await host.settle();
    expect(picker(host).props.value).toBe(1); expect(renderToStaticMarkup(picker(host))).toContain("v1");
    await submit(host); expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "careful", version: 1 });
    change(host, "experiment-preset-version", ""); await submit(host);
    expect(api.startExperiment.mock.calls[1]?.[0].preset).toEqual({ id: "careful" });
  });
  it("submits saved checks alongside the pinned setting", async () => {
    const { host, api } = setup(); await host.settle(); change(host, "experiment-preset-version", "1");
    const check = elements(host.tree).find((item) => item.props["aria-label"] === "Saved check quality v2")!;
    check.props.onChange!({ target: { value: "", checked: true } }); host.render(); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0]).toMatchObject({ preset: { id: "careful", version: 1 },
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }, { ref: "quality@2" }] });
  });
  it("starts with the active version after switching settings and keeps As written unversioned", async () => {
    const { host, api } = setup(); await host.settle(); change(host, "experiment-preset-version", "1");
    change(host, "experiment-preset", "quick"); await host.settle(); await submit(host);
    expect(picker(host).props.value).toBe(""); expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "quick" });
    change(host, "experiment-preset", ""); await host.settle(); await submit(host);
    expect(controls(host.tree, "experiment-preset-version")).toHaveLength(0);
    expect(api.startExperiment.mock.calls[1]?.[0].preset).toBeNull();
    change(host, "experiment-preset", "careful"); await host.settle(); await submit(host);
    expect(api.startExperiment.mock.calls[2]?.[0].preset).toEqual({ id: "careful" });
  });
  it("ignores a previous setting's late response", async () => {
    const pending = deferred<StudioPreset>();
    const { host, api } = setup(async (id) => id === "careful" ? pending.promise : preset(id, 3)); await host.settle();
    change(host, "experiment-preset", "quick"); await host.settle();
    pending.resolve(preset("careful", 4)); await host.settle();
    expect(renderToStaticMarkup(picker(host))).not.toContain("v4");
    change(host, "experiment-preset-version", "3"); await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0].preset).toEqual({ id: "quick", version: 3 });
  });
  it("does not offer inherited versions or inherited version numbers", async () => {
    const inherited = preset(); Reflect.deleteProperty(inherited, "versions"); Object.setPrototypeOf(inherited, { versions: [version(8)] });
    const { host, api } = setup(async () => inherited); await host.settle();
    expect(picker(host)).toBeDefined(); expect(renderToStaticMarkup(picker(host))).not.toContain("v8");
    const inheritedNumber = version(9); Reflect.deleteProperty(inheritedNumber, "version"); Object.setPrototypeOf(inheritedNumber, { version: 9 });
    api.preset.mockResolvedValue({ ...preset(), versions: [version(1), inheritedNumber] });
    click(host, "experiment-preset-versions-refresh"); await host.settle();
    expect(renderToStaticMarkup(picker(host))).toContain("v1");
    expect(renderToStaticMarkup(picker(host))).not.toContain("v9");
  });
});
