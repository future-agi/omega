// Import rows (paste or file, JSONL or CSV) in a set of tests, with the per-line errors the server gives, and a test's
// split: shown on its line and edited with the other fields.
import { type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioDataset, type StudioDatasetRow } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, type ControlProps } from "../presets/actions.test-helpers.js";
import { DatasetView } from "./DatasetView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
vi.mock("../experiments/ExperimentForm.js", () => ({ ExperimentForm: () => null }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid={`json-editor:${label}`} aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); });

const row = (id: string, extra: Record<string, unknown> = {}): StudioDatasetRow =>
  ({ id, input: { question: id }, output: null, source: null, createdAt: "2026-11-18T00:00:00.000Z", ...extra }) as StudioDatasetRow;

function api(rows: readonly StudioDatasetRow[] = [row("row_1", { split: "train" }), row("row_2")]) {
  let dataset: StudioDataset = { protocol: "studio-datasets/1", name: "lanes", location: null, rows };
  const client = {
    datasets: vi.fn(async () => ({ protocol: "studio-datasets/1", location: null, datasets: [] })),
    dataset: vi.fn(async (_name: string): Promise<StudioDataset> => dataset),
    experiments: vi.fn(async () => ({ protocol: "studio-experiments/1", experiments: [] })),
    addDatasetRows: vi.fn(async (_name: string, _text: string, _format: string) => ({ protocol: "studio-datasets/1", dataset: "lanes", added: [row("n1"), row("n2")], rows: 4 })),
    updateDatasetRow: vi.fn(async (_name: string, rowId: string, update: Record<string, unknown>) => {
      const next = { ...dataset.rows.find((item) => item.id === rowId)!, ...update } as StudioDatasetRow;
      dataset = { ...dataset, rows: dataset.rows.map((item) => (item.id === rowId ? next : item)) };
      return { protocol: "studio-datasets/1", dataset: "lanes", row: next, rows: dataset.rows.length };
    })
  };
  connectionState.connection.call.mockImplementation((call: (value: typeof client) => unknown) => call(client));
  return client;
}
async function view(): Promise<{ client: ReturnType<typeof api>; host: ActionHost }> {
  const client = api();
  const host = new ActionHost((): ReactElement => <DatasetView entryId="router" name="lanes" experimentId={undefined} chooseExperiment={() => undefined} openRun={() => undefined} />);
  hosts.push(host);
  await host.settle();
  return { client, host };
}
const one = (host: ActionHost, id: string) => {
  const found = controls(host.tree, id);
  expect(found, id).toHaveLength(1);
  return found[0] as ReactElement<ControlProps & { value?: string; onSubmit?: (event: { preventDefault(): void }) => void }>;
};
const shown = (host: ActionHost, id: string) => controls(host.tree, id).length > 0;
async function send(host: ActionHost) { one(host, "dataset-import-form").props.onSubmit!({ preventDefault() {} }); host.render(); await host.settle(); }
const text = (value: unknown) => JSON.stringify(value);

describe("Import rows", () => {
  it("offers Import rows, which opens a paste box and a file choice, and sends the pasted JSONL as it is", async () => {
    const { client, host } = await view();
    expect(shown(host, "dataset-import-form")).toBe(false);
    click(host, "dataset-import-open");
    expect(shown(host, "dataset-import-text")).toBe(true);
    expect(shown(host, "dataset-import-file")).toBe(true);
    const lines = '{"input":{"q":1}}\n{"input":"two","split":"test"}\n';
    change(host, "dataset-import-text", lines);
    await send(host);
    expect(client.addDatasetRows).toHaveBeenCalledExactlyOnceWith("lanes", lines, "jsonl");
    expect(text(one(host, "dataset-import-done").props.children)).toContain("Added 2 tests");
    expect(client.dataset.mock.calls.length).toBeGreaterThan(1);
  });

  it("CSV is sent as CSV: chosen by hand, or from a file named .csv", async () => {
    const { client, host } = await view();
    click(host, "dataset-import-open");
    change(host, "dataset-import-format", "csv");
    change(host, "dataset-import-text", "input\n1\n");
    await send(host);
    expect(client.addDatasetRows).toHaveBeenLastCalledWith("lanes", "input\n1\n", "csv");
    const file = { name: "rows.csv", text: async () => "input,split\n2,dev\n" };
    one(host, "dataset-import-file").props.onChange!({ target: { files: [file], value: "" } } as never);
    await host.settle();
    await send(host);
    expect(client.addDatasetRows).toHaveBeenLastCalledWith("lanes", "input,split\n2,dev\n", "csv");
  });

  it("shows each line's error from the server (line number and reason), keeps the pasted text, and adds nothing", async () => {
    const { client, host } = await view();
    client.addDatasetRows.mockRejectedValueOnce(new StudioClientError(422, "invalid_rows", "2 lines are not rows", {
      errors: [{ line: 2, reason: "input is not JSON" }, { line: 5, reason: "split is not a split name" }]
    }));
    click(host, "dataset-import-open");
    change(host, "dataset-import-text", "{}\n{oops\n");
    await send(host);
    const errors = controls(host.tree, "dataset-import-error").map((item) => text(item.props.children));
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("Line 2");
    expect(errors[0]).toContain("input is not JSON");
    expect(errors[1]).toContain("Line 5");
    expect(one(host, "dataset-import-text").props.value).toBe("{}\n{oops\n");
    expect(shown(host, "dataset-import-done")).toBe(false);
  });

  it("asks for something to import before it sends anything", async () => {
    const { client, host } = await view();
    click(host, "dataset-import-open");
    await send(host);
    expect(client.addDatasetRows).not.toHaveBeenCalled();
    expect(shown(host, "dataset-import-problem")).toBe(true);
  });

  it("a read-only view offers no import", async () => {
    const client = api();
    const host = new ActionHost((): ReactElement => <DatasetView entryId="router" name="lanes" experimentId={undefined} chooseExperiment={() => undefined} openRun={() => undefined} readOnly />);
    hosts.push(host);
    await host.settle();
    expect(client.dataset).toHaveBeenCalled();
    expect(shown(host, "dataset-import-open")).toBe(false);
  });
});

describe("A test's split", () => {
  it("is shown on the test's line when it has one, and edited with Edit: a split alone is a change, blank clears it", async () => {
    const { client, host } = await view();
    const labels = controls(host.tree, "dataset-row-split-label").map((item) => text(item.props.children));
    expect(labels).toHaveLength(1);
    expect(labels[0]).toContain("train");
    click(host, "dataset-row-edit", 0);
    expect(one(host, "dataset-row-split").props.value).toBe("train");
    expect(shown(host, "dataset-row-save")).toBe(false);
    change(host, "dataset-row-split", "test");
    expect(shown(host, "dataset-row-save")).toBe(true);
    click(host, "dataset-row-save");
    await host.settle();
    expect(client.updateDatasetRow).toHaveBeenLastCalledWith("lanes", "row_1", { split: "test" });
    click(host, "dataset-row-edit", 0);
    change(host, "dataset-row-split", "  ");
    click(host, "dataset-row-save");
    await host.settle();
    expect(client.updateDatasetRow).toHaveBeenLastCalledWith("lanes", "row_1", { split: null });
  });

  it("a split that is not a split name says so and hides Save", async () => {
    const { host } = await view();
    click(host, "dataset-row-edit", 1);
    change(host, "dataset-row-split", "has space");
    expect(shown(host, "dataset-row-save")).toBe(false);
    expect(shown(host, "dataset-row-split-problem")).toBe(true);
  });
});
