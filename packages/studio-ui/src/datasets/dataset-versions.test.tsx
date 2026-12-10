import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type {
  StudioClient, StudioDataset, StudioDatasetRow, StudioDatasetVersion, StudioDatasetVersionList, StudioExperiment
} from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { DatasetView } from "./DatasetView.js";
import { ExperimentResults } from "../experiments/ExperimentResults.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn(), info: undefined }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
vi.mock("../experiments/ExperimentForm.js", () => ({
  ExperimentForm: ({ datasetVersion }: { readonly datasetVersion?: number }) => (
    <div data-testid="mock-experiment-form" data-dataset-version={datasetVersion ?? ""} />
  )
}));

const hosts: ActionHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.unmount();
  vi.clearAllMocks();
});

const AT = "2026-12-01T00:00:00.000Z";
const row = (id: string, input: string): StudioDatasetRow => ({ id, input, output: `out:${input}`, source: null, createdAt: AT });

describe("DatasetView version selector and ExperimentResults datasetVersion display", () => {
  it("loads versions, switches to a historical read-only snapshot, pins ExperimentForm, and returns to latest", async () => {
    const v1Rows = [row("row_1", "first")];
    const v2Rows = [row("row_1", "first"), row("row_2", "second")];
    const client = {
      dataset: vi.fn(async (): Promise<StudioDataset> => ({ protocol: "studio-datasets/1", name: "cases", location: null, rows: v2Rows })),
      datasetVersions: vi.fn(async (): Promise<StudioDatasetVersionList> => ({
        protocol: "studio-datasets/1",
        dataset: "cases",
        currentVersion: 2,
        versions: [
          { version: 1, label: "v1", createdAt: AT, rows: 1, operation: "add" },
          { version: 2, label: "v2", createdAt: AT, rows: 2, operation: "add" }
        ]
      })),
      datasetVersion: vi.fn(async (_name: string, version: number | string): Promise<StudioDatasetVersion> => ({
        protocol: "studio-datasets/1",
        dataset: "cases",
        version: Number(version),
        label: `v${version}`,
        createdAt: AT,
        operation: "add",
        rows: Number(version) === 1 ? v1Rows : v2Rows
      })),
      experiments: vi.fn(async () => ({
        protocol: "studio-experiments/1" as const,
        experiments: [{
          protocol: "studio-experiments/1" as const,
          id: "exp_1",
          name: "cases · as written",
          dataset: "cases",
          datasetVersion: 1,
          entryId: "triage",
          preset: null,
          status: "completed" as const,
          total: 1,
          done: 1,
          scored: 1,
          passed: 1,
          score: 1,
          createdAt: AT,
          updatedAt: AT,
          endedAt: AT,
          problem: null
        }]
      }))
    } satisfies Pick<StudioClient, "dataset" | "datasetVersions" | "datasetVersion" | "experiments">;
    connectionState.connection.call.mockImplementation((call: (value: typeof client) => unknown) => call(client));

    const host = new ActionHost((): ReactElement => (
      <DatasetView entryId="triage" name="cases" experimentId={undefined} chooseExperiment={() => undefined} openRun={() => undefined} />
    ));
    hosts.push(host);
    await host.settle();

    expect(controls(host.tree, "dataset-version-select")).toHaveLength(1);
    expect(controls(host.tree, "dataset-row")).toHaveLength(2);
    expect(controls(host.tree, "dataset-row-edit")).toHaveLength(2);
    expect(controls(host.tree, "dataset-delete")).toHaveLength(1);

    change(host, "dataset-version-select", "1");
    await host.settle();

    expect(client.datasetVersion).toHaveBeenCalledWith("cases", 1);
    expect(controls(host.tree, "dataset-version-banner")).toHaveLength(1);
    expect(controls(host.tree, "dataset-row")).toHaveLength(1);
    expect(controls(host.tree, "dataset-row-edit")).toHaveLength(0);
    expect(controls(host.tree, "dataset-delete")).toHaveLength(0);
    expect(controls(host.tree, "dataset-add-example")).toHaveLength(0);
    expect((controls(host.tree, "mock-experiment-form")[0]?.props as Record<string, unknown> | undefined)?.["data-dataset-version"]).toBe(1);

    click(host, "dataset-version-latest");
    await host.settle();
    expect(controls(host.tree, "dataset-version-banner")).toHaveLength(0);
    expect(controls(host.tree, "dataset-row")).toHaveLength(2);
    expect(controls(host.tree, "dataset-delete")).toHaveLength(1);
  });

  it("renders Dataset vN badge on ExperimentResults when datasetVersion is recorded", () => {
    const exp: StudioExperiment = {
      protocol: "studio-experiments/1",
      id: "exp_2",
      name: "cases · as written",
      dataset: "cases",
      datasetVersion: 3,
      entryId: "triage",
      preset: null,
      status: "completed",
      total: 1,
      done: 1,
      scored: 1,
      passed: 1,
      score: 1,
      createdAt: AT,
      updatedAt: AT,
      endedAt: AT,
      problem: null,
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }],
      results: []
    };
    const markup = renderToStaticMarkup(<ExperimentResults experiment={exp} rows={[]} openRun={() => undefined} />);
    expect(markup).toContain('data-testid="experiment-dataset-version"');
    expect(markup).toContain("Dataset v3");
  });
});
