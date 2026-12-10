// Editing a test before and after it is kept (LangSmith parity), on the real components with the lifecycle host
// (presets/actions.test-helpers): "Keep as a test" shows the turn's input and reference output in the JSON editor,
// prefilled with what the server would keep (previewDatasetRow), and Keep sends the edit; a kept test's Edit opens
// the same editor and Save sends PATCH (updateDatasetRow). No control is drawn disabled: Keep and Save are shown
// only when they can act (valid JSON; for Save, also changed). The JSON editor (CodeMirror) is a DOM leaf, drawn
// here as a text area with its label.
import { type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  StudioClient, StudioDataset, StudioDatasetRow, StudioDatasetRowAdded, StudioDatasetRowPreview, StudioDatasetRowUpdated
} from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, type ControlProps } from "../presets/actions.test-helpers.js";
import { AddToDataset } from "./AddToDataset.js";
import { DatasetView } from "./DatasetView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
vi.mock("../experiments/ExperimentForm.js", () => ({ ExperimentForm: () => null }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid={`json-editor:${label}`} aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const SOURCE = { runId: "run_1", nodeId: "route", superstep: 2, entryId: "router" };
const preview: StudioDatasetRowPreview = { protocol: "studio-datasets/1", input: { question: "Which lane?" }, output: { route: "fast" }, source: SOURCE };
const keptRow: StudioDatasetRow = { id: "row_1", input: preview.input, output: preview.output, source: SOURCE, createdAt: "2026-11-18T00:00:00.000Z" };
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const INPUT = "json-editor:Test input";
const OUTPUT = "json-editor:Reference output";

function api(initialRows: readonly StudioDatasetRow[] = []) {
  let dataset: StudioDataset = { protocol: "studio-datasets/1", name: "lanes", location: null, rows: initialRows };
  const client = {
    datasets: vi.fn(async (): ReturnType<StudioClient["datasets"]> => ({ protocol: "studio-datasets/1", location: null, datasets: [] })),
    dataset: vi.fn(async (_name: string): Promise<StudioDataset> => dataset),
    experiments: vi.fn(async (_options?: Parameters<StudioClient["experiments"]>[0]): ReturnType<StudioClient["experiments"]> => ({
      protocol: "studio-experiments/1", experiments: []
    })),
    previewDatasetRow: vi.fn(async (_runId: string, _step: Parameters<StudioClient["previewDatasetRow"]>[1]): Promise<StudioDatasetRowPreview> => preview),
    addDatasetRow: vi.fn(async (_name: string, _request: Parameters<StudioClient["addDatasetRow"]>[1]): Promise<StudioDatasetRowAdded> =>
      ({ protocol: "studio-datasets/1", dataset: "lanes", row: keptRow, rows: 1 })),
    updateDatasetRow: vi.fn(async (_name: string, rowId: string, update: Parameters<StudioClient["updateDatasetRow"]>[2]): Promise<StudioDatasetRowUpdated> => {
      const row = { ...dataset.rows.find((item) => item.id === rowId)!, ...update } as StudioDatasetRow;
      dataset = { ...dataset, rows: dataset.rows.map((item) => (item.id === rowId ? row : item)) };
      return { protocol: "studio-datasets/1", dataset: "lanes", row, rows: dataset.rows.length };
    })
  } satisfies Pick<StudioClient, "datasets" | "dataset" | "experiments" | "previewDatasetRow" | "addDatasetRow" | "updateDatasetRow">;
  connectionState.connection.call.mockImplementation((call: (value: typeof client) => unknown) => call(client));
  return client;
}

async function mount(view: () => ReactElement): Promise<ActionHost> {
  const host = new ActionHost(view);
  hosts.push(host);
  await host.settle();
  return host;
}
const one = (host: ActionHost, id: string) => {
  const found = controls(host.tree, id);
  expect(found, id).toHaveLength(1);
  return found[0] as ReactElement<ControlProps & { defaultValue?: string; onSubmit?: (event: { preventDefault(): void }) => void }>;
};
const shown = (host: ActionHost, id: string) => controls(host.tree, id).length > 0;
const disabledAnywhere = (host: ActionHost) => ["dataset-add-save", "dataset-row-save", "dataset-row-edit", "dataset-row-edit-cancel"]
  .flatMap((id) => controls(host.tree, id)).filter((control) => control.props.disabled === true);
async function keep(host: ActionHost) {
  one(host, "dataset-add-form").props.onSubmit!({ preventDefault() {} });
  host.render(); await host.settle();
}

describe("Keep as a test: the turn is shown in the JSON editor before it is kept", () => {
  async function opened() {
    const client = api();
    vi.stubGlobal("window", { localStorage: { getItem: () => "lanes", setItem: () => undefined } });
    const host = await mount(() => <AddToDataset entryId="router" runId="run_1" nodeId="route" superstep={2} />);
    click(host, "dataset-add-open");
    await host.settle();
    return { client, host };
  }

  it("opening it reads the row Keep would keep and shows its input and reference output, prefilled", async () => {
    const { client, host } = await opened();
    expect(client.previewDatasetRow).toHaveBeenCalledWith("run_1", { nodeId: "route", superstep: 2 });
    expect(one(host, INPUT).props.defaultValue).toBe(pretty(preview.input));
    expect(one(host, OUTPUT).props.defaultValue).toBe(pretty(preview.output));
    expect(shown(host, "dataset-add-save")).toBe(true);
    expect(disabledAnywhere(host)).toEqual([]);
  });

  it("Keep unedited sends the step alone (the server keeps its turn); edited, it sends the edit with the step", async () => {
    const { client, host } = await opened();
    await keep(host);
    expect(client.addDatasetRow).toHaveBeenLastCalledWith("lanes", { step: { runId: "run_1", nodeId: "route", superstep: 2 } });

    const second = await opened();
    change(second.host, INPUT, '{"question":"Which lane, edited?"}');
    change(second.host, OUTPUT, '{"route":"slow"}');
    await keep(second.host);
    expect(second.client.addDatasetRow).toHaveBeenLastCalledWith("lanes", {
      step: { runId: "run_1", nodeId: "route", superstep: 2 },
      edited: { input: { question: "Which lane, edited?" }, output: { route: "slow" } }
    });
  });

  it("a blank reference output keeps the test without one (null); JSON that does not parse hides Keep and says why", async () => {
    const { client, host } = await opened();
    change(host, INPUT, "{not json");
    expect(shown(host, "dataset-add-save")).toBe(false);
    expect(one(host, "dataset-add-json-problem").props.children).toBeDefined();
    change(host, INPUT, '"plain"');
    change(host, OUTPUT, "  ");
    expect(shown(host, "dataset-add-save")).toBe(true);
    await keep(host);
    expect(client.addDatasetRow).toHaveBeenLastCalledWith("lanes", {
      step: { runId: "run_1", nodeId: "route", superstep: 2 }, edited: { input: "plain", output: null }
    });
  });
});

describe("A kept test can be edited: Edit opens the same editor, Save sends PATCH", () => {
  async function view(readOnly = false) {
    const client = api([keptRow, { ...keptRow, id: "row_2", input: "second", output: null }]);
    const host = await mount(() => <DatasetView entryId="router" name="lanes" experimentId={undefined}
      chooseExperiment={() => undefined} openRun={() => undefined} readOnly={readOnly} />);
    return { client, host };
  }

  it("each test offers Edit; the editor shows its input and reference output, and Save only once the JSON is valid and changed", async () => {
    const { host } = await view();
    expect(controls(host.tree, "dataset-row-edit")).toHaveLength(2);
    click(host, "dataset-row-edit", 0);
    expect(one(host, INPUT).props.defaultValue).toBe(pretty(keptRow.input));
    expect(one(host, OUTPUT).props.defaultValue).toBe(pretty(keptRow.output));
    expect(shown(host, "dataset-row-save")).toBe(false);
    change(host, INPUT, pretty(keptRow.input).replace(/\n\s*/g, ""));
    expect(shown(host, "dataset-row-save"), "the same JSON, written differently, is not a change").toBe(false);
    change(host, INPUT, '{"question":');
    expect(shown(host, "dataset-row-save")).toBe(false);
    change(host, INPUT, '{"question":"Which lane, really?"}');
    expect(shown(host, "dataset-row-save")).toBe(true);
    expect(disabledAnywhere(host)).toEqual([]);
  });

  it("Save sends only what changed, the row shows the edit, and the editor closes (round trip)", async () => {
    const { client, host } = await view();
    click(host, "dataset-row-edit", 0);
    change(host, OUTPUT, '{"route":"slow"}');
    click(host, "dataset-row-save");
    await host.settle();
    expect(client.updateDatasetRow).toHaveBeenCalledWith("lanes", "row_1", { output: { route: "slow" } });
    expect(shown(host, "dataset-row-editor")).toBe(false);
    expect(client.dataset.mock.calls.length).toBeGreaterThan(1);
    const answers = controls(host.tree, "dataset-row-output").map((cell) => JSON.stringify(cell.props.children));
    expect(answers[0]).toContain("slow");
    // Clearing a reference: a blank output is null.
    click(host, "dataset-row-edit", 0);
    change(host, OUTPUT, "");
    click(host, "dataset-row-save");
    await host.settle();
    expect(client.updateDatasetRow).toHaveBeenLastCalledWith("lanes", "row_1", { output: null });
  });

  it("Cancel closes the editor without a write; a read-only view offers no Edit", async () => {
    const { client, host } = await view();
    click(host, "dataset-row-edit", 1);
    change(host, INPUT, '"changed"');
    click(host, "dataset-row-edit-cancel");
    expect(shown(host, "dataset-row-editor")).toBe(false);
    expect(client.updateDatasetRow).not.toHaveBeenCalled();
    const readOnly = await view(true);
    expect(shown(readOnly.host, "dataset-row-edit")).toBe(false);
  });
});

describe("Review follow-ups: a failed read can be tried again; a late save closes only its own editor", () => {
  it("when the turn cannot be read, Try again reads it again and the editor and Keep appear", async () => {
    const client = api();
    client.previewDatasetRow.mockRejectedValueOnce(new Error("Studio is not reachable"));
    vi.stubGlobal("window", { localStorage: { getItem: () => "lanes", setItem: () => undefined } });
    const host = await mount(() => <AddToDataset entryId="router" runId="run_1" nodeId="route" superstep={2} />);
    click(host, "dataset-add-open");
    await host.settle();
    expect(shown(host, "dataset-add-save")).toBe(false);
    expect(one(host, "dataset-add-turn-problem").props.children).toBe("Studio is not reachable");
    click(host, "dataset-add-retry");
    await host.settle();
    expect(client.previewDatasetRow).toHaveBeenCalledTimes(2);
    expect(one(host, INPUT).props.defaultValue).toBe(pretty(preview.input));
    expect(shown(host, "dataset-add-save")).toBe(true);
  });

  it("after a failed re-read, Try again shows the edit Keep will send, not the unedited turn", async () => {
    const client = api();
    vi.stubGlobal("window", { localStorage: { getItem: () => "lanes", setItem: () => undefined } });
    const host = await mount(() => <AddToDataset entryId="router" runId="run_1" nodeId="route" superstep={2} />);
    try {
      click(host, "dataset-add-open");
      await host.settle();
      change(host, INPUT, '{"question":"edited"}');
      client.previewDatasetRow.mockRejectedValueOnce(new Error("Studio is not reachable"));
      connectionState.epoch = 2;
      host.render();
      await host.settle();
      expect(one(host, "dataset-add-turn-problem").props.children).toBe("Studio is not reachable");
      click(host, "dataset-add-retry");
      await host.settle();
      expect(one(host, INPUT).props.defaultValue).toBe('{"question":"edited"}');
      await keep(host);
      expect(client.addDatasetRow).toHaveBeenLastCalledWith("lanes", expect.objectContaining({
        edited: expect.objectContaining({ input: { question: "edited" } })
      }));
    } finally { connectionState.epoch = 1; }
  });

  it("a save of one test that ends after another test's Edit was opened leaves that editor open", async () => {
    const client = api([keptRow, { ...keptRow, id: "row_2", input: "second", output: null }]);
    const host = await mount(() => <DatasetView entryId="router" name="lanes" experimentId={undefined}
      chooseExperiment={() => undefined} openRun={() => undefined} />);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const plain = client.updateDatasetRow.getMockImplementation()!;
    client.updateDatasetRow.mockImplementationOnce(async (...args) => { await gate; return plain(...args); });
    click(host, "dataset-row-edit", 0);
    change(host, OUTPUT, '{"route":"slow"}');
    click(host, "dataset-row-save");
    await host.settle();
    // The first test is saving; the second one's Edit is opened meanwhile.
    click(host, "dataset-row-edit", 0);
    expect(one(host, INPUT).props.defaultValue).toBe(pretty("second"));
    finish();
    await host.settle();
    expect(client.updateDatasetRow).toHaveBeenCalledWith("lanes", "row_1", { output: { route: "slow" } });
    expect(shown(host, "dataset-row-editor")).toBe(true);
    expect(one(host, INPUT).props.defaultValue).toBe(pretty("second"));
  });
});
