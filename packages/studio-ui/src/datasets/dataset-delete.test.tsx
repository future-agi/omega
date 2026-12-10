import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { StudioClient, StudioDataset, StudioDatasetDeleted, StudioDatasetRow } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { DatasetsSheet } from "./DatasetsSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
vi.mock("../experiments/ExperimentForm.js", () => ({ ExperimentForm: () => null }));
vi.mock("./datasets.css", () => ({}));

const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const SOURCE = { runId: "run_1", nodeId: "route", superstep: 2, entryId: "router" };
const row = (id: string): StudioDatasetRow => ({ id, input: { question: id }, output: null, source: SOURCE, createdAt: "2026-11-18T00:00:00.000Z" });

function api() {
  const names = ["lanes", "billing"];
  const rows = [row("row_1"), row("row_2")];
  const client = {
    datasets: vi.fn(async (): ReturnType<StudioClient["datasets"]> => ({
      protocol: "studio-datasets/1", location: null,
      datasets: names.map((name) => ({ name, rows: rows.length, updatedAt: null, entries: ["router"] }))
    })),
    dataset: vi.fn(async (name: string): Promise<StudioDataset> => ({ protocol: "studio-datasets/1", name, location: null, rows })),
    experiments: vi.fn(async (): ReturnType<StudioClient["experiments"]> => ({ protocol: "studio-experiments/1", experiments: [] })),
    deleteDataset: vi.fn(async (name: string): Promise<StudioDatasetDeleted> => {
      names.splice(names.indexOf(name), 1);
      return { protocol: "studio-datasets/1", dataset: name, rows: rows.length };
    })
  } satisfies Pick<StudioClient, "datasets" | "dataset" | "experiments" | "deleteDataset">;
  connectionState.connection.call.mockImplementation((call: (value: typeof client) => unknown) => call(client));
  return client;
}

async function open(readOnly?: string) {
  const client = api();
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined, location: { hash: "" } });
  vi.stubGlobal("document", { activeElement: null });
  const host = new ActionHost((): ReactElement => <DatasetsSheet entryId="router" close={() => undefined} readOnly={readOnly} />);
  hosts.push(host);
  await host.settle();
  return { client, host };
}
const text = (host: ActionHost, id: string) => controls(host.tree, id).map((control) => [control.props.children].flat(3).join("")).join("|");

describe("Delete a whole test set", () => {
  it("confirming sends DELETE /datasets/{name} and the list no longer shows it", async () => {
    const { client, host } = await open();
    expect(controls(host.tree, "dataset-choice")).toHaveLength(2);
    click(host, "dataset-delete");
    expect(client.deleteDataset).not.toHaveBeenCalled();
    expect(text(host, "dataset-delete-confirm")).toContain("Delete lanes and its 2 tests?");
    const readsOfLanes = () => client.dataset.mock.calls.filter(([name]) => name === "lanes").length;
    const before = readsOfLanes();
    click(host, "dataset-delete-yes");
    await host.settle();
    expect(client.deleteDataset).toHaveBeenCalledWith("lanes");
    expect(readsOfLanes(), "the deleted set is not read again").toBe(before);
    expect(controls(host.tree, "dataset-view").map((view) => view.props["data-dataset" as keyof typeof view.props])).not.toContain("lanes");
    expect(controls(host.tree, "dataset-choice").map((choice) => choice.props["data-dataset" as keyof typeof choice.props])).toEqual(["billing"]);
    expect(text(host, "dataset-deleted")).toContain("Deleted lanes");
  });

  it("Keep dismisses the question without a write", async () => {
    const { client, host } = await open();
    click(host, "dataset-delete");
    click(host, "dataset-delete-keep");
    expect(controls(host.tree, "dataset-delete-confirm")).toHaveLength(0);
    expect(client.deleteDataset).not.toHaveBeenCalled();
  });

  it("read-only shows no delete", async () => {
    const { host } = await open("This agent cannot run here.");
    expect(controls(host.tree, "dataset-view")).toHaveLength(1);
    expect(controls(host.tree, "dataset-delete")).toHaveLength(0);
  });
});
