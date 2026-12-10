import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioDataset, StudioDatasetRow, StudioDatasetRowAdded } from "@omega/studio-protocol/client";
import { ActionHost, change, controls, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { DatasetView } from "./DatasetView.js";
import { useEntryKeys, type EntryKeyActions } from "../app/useEntryKeys.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
vi.mock("../experiments/ExperimentForm.js", () => ({ ExperimentForm: () => null }));
const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); vi.unstubAllGlobals(); });
const row: StudioDatasetRow = { id: "manual-example", input: { question: "A new question" }, output: null, source: null, createdAt: null };
const added: StudioDatasetRowAdded = { protocol: "studio-datasets/1", dataset: "examples", row, rows: 1 };

async function setup(readOnly = false, initialRows: readonly StudioDatasetRow[] = []) {
  let dataset: StudioDataset = { protocol: "studio-datasets/1", name: "examples", location: null, rows: initialRows };
  const api = {
    dataset: vi.fn(async (_name: string): Promise<StudioDataset> => dataset),
    experiments: vi.fn(async (_options?: Parameters<StudioClient["experiments"]>[0]): ReturnType<StudioClient["experiments"]> => ({
      protocol: "studio-experiments/1", experiments: []
    })),
    addDatasetRow: vi.fn(async (_name: string, _request: Parameters<StudioClient["addDatasetRow"]>[1]): Promise<StudioDatasetRowAdded> => {
      dataset = { ...dataset, rows: [row] };
      return added;
    }),
    startExperiment: vi.fn(async (): ReturnType<StudioClient["startExperiment"]> => { throw new Error("Must not run an example"); })
  } satisfies Pick<StudioClient, "dataset" | "experiments" | "addDatasetRow" | "startExperiment">;
  connectionState.connection.call.mockImplementation((call: (client: typeof api) => unknown) => call(api));
  const host = new ActionHost(() => <DatasetView entryId="router" name="examples" experimentId={undefined}
    chooseExperiment={() => undefined} openRun={() => undefined} readOnly={readOnly} />);
  hosts.push(host); await host.settle();
  return { host, api };
}

type FormKeyEvent = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "preventDefault" | "stopPropagation">;
type FormProps = ControlProps & {
  onSubmit?: (event: { preventDefault(): void }) => void;
  onKeyDown?: (event: FormKeyEvent) => void;
};
function entryKeys() {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  const actions = { primary: vi.fn(), cancel: vi.fn(), step: vi.fn(), node: vi.fn(), openNode: vi.fn(),
    fit: vi.fn(), escape: vi.fn(), help: vi.fn() } satisfies EntryKeyActions;
  function Keys() { useEntryKeys(actions); return null; }
  hosts.push(new ActionHost(() => <Keys />));
  return { target, actions };
}
function keyEvent(key: string, modifier: "ctrlKey" | "metaKey" | undefined, typing = true) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
    key, ctrlKey: modifier === "ctrlKey", metaKey: modifier === "metaKey", altKey: false
  });
  Object.defineProperty(event, "target", { value: { closest: () => typing ? {} : null } });
  return event;
}
function bubbleKey(host: ActionHost, target: EventTarget, event: ReturnType<typeof keyEvent>) {
  form(host).props.onKeyDown?.(event);
  if (!event.cancelBubble) target.dispatchEvent(event);
}
function form(host: ActionHost) {
  const found = controls(host.tree, "dataset-example-form");
  expect(found, "an Add example form inside the existing tests").toHaveLength(1);
  return found[0] as ReactElement<FormProps>;
}
function submit(host: ActionHost) {
  form(host).props.onSubmit!({ preventDefault() {} }); host.render();
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const draftInput = '{"question":"A new question","nested":{"values":[0,false,null,"雪"]}}';
const draftOutput = '{"answer":["yes",{"score":0.5}],"empty":""}';

async function fill(host: ActionHost, input = draftInput, output = draftOutput) {
  form(host);
  change(host, "dataset-example-input", input);
  change(host, "dataset-example-output", output);
}

describe("Add an example to existing tests", () => {
  it("saves exact JSON input and reference output, refreshes the list and never starts a test run", async () => {
    const { host, api } = await setup(); await fill(host); submit(host); await host.settle();
    expect(api.addDatasetRow).toHaveBeenCalledExactlyOnceWith("examples", { input: JSON.parse(draftInput), output: JSON.parse(draftOutput) });
    expect(api.dataset).toHaveBeenCalledTimes(2);
    expect(controls(host.tree, "dataset-row")).toHaveLength(1);
    expect(html(host)).toContain("A new question");
    expect(api.startExperiment).not.toHaveBeenCalled();
    expect(controls(host.tree, "dataset-example-input")[0]?.props.value).toBe("");
  });

  it.each<[string, StudioDatasetRow["input"]]>([["null", null], ["false", false], ["0", 0], ['"text"', "text"], ["[]", []]])(
    "preserves JSON values such as %s without substituting defaults", async (text, value) => {
      const { host, api } = await setup(); await fill(host, text, text); submit(host); await host.settle();
      expect(api.addDatasetRow).toHaveBeenCalledExactlyOnceWith("examples", { input: value, output: value });
    }
  );

  it.each([
    ["{", draftOutput, /input.*valid JSON/i],
    ["", draftOutput, /input.*required/i],
    ["   ", draftOutput, /input.*required/i],
    [draftInput, "{", /reference output.*valid JSON/i]
  ])("rejects invalid input %j or output %j before writing", async (input, output, message) => {
    const { host, api } = await setup(); await fill(host, input, output); submit(host); await host.settle();
    expect(api.addDatasetRow).not.toHaveBeenCalled();
    expect(html(host)).toMatch(message);
    expect(html(host)).toContain('role="alert"');
    expect(controls(host.tree, "dataset-example-input")[0]?.props.value).toBe(input);
    expect(controls(host.tree, "dataset-example-output")[0]?.props.value).toBe(output);
  });

  it.each([
    ['{"amount":1e400}', draftOutput, /input.*finite/i],
    ['[-1e400]', draftOutput, /input.*finite/i],
    [draftInput, '{"amount":1e400}', /reference output.*finite/i],
    [draftInput, "-1e400", /reference output.*finite/i]
  ])("keeps overflowing input %j or output %j unchanged without writing", async (input, output, message) => {
    const { host, api } = await setup(); await fill(host, input, output); submit(host); await host.settle();
    expect(api.addDatasetRow).not.toHaveBeenCalled();
    expect(html(host)).toMatch(message);
    expect(html(host)).toContain('role="alert"');
    expect(controls(host.tree, "dataset-example-input")[0]?.props.value).toBe(input);
    expect(controls(host.tree, "dataset-example-output")[0]?.props.value).toBe(output);
    expect(controls(host.tree, "dataset-example-save")[0]?.props.disabled).toBe(false);
  });

  it.each([
    ["ctrlKey", "input"], ["metaKey", "input"],
    ["ctrlKey", "output"], ["metaKey", "output"],
    ["ctrlKey", "save"], ["metaKey", "save"]
  ] as const)("blocks %s execution shortcuts from the %s control before they reach the entry", async (modifier, control) => {
    const { target, actions } = entryKeys();
    const { host, api } = await setup(); await fill(host);
    expect(controls(host.tree, `dataset-example-${control}`)).toHaveLength(1);
    // The real window listener continues a paused entry even when its target is a textarea.
    target.dispatchEvent(keyEvent("Enter", modifier));
    expect(actions.primary).toHaveBeenCalledOnce();
    actions.primary.mockClear();
    for (const key of ["Enter", "."]) {
      const event = keyEvent(key, modifier, control !== "save");
      bubbleKey(host, target, event);
      expect(actions.primary).not.toHaveBeenCalled();
      expect(actions.cancel).not.toHaveBeenCalled();
    }
    expect(api.addDatasetRow).not.toHaveBeenCalled();
    expect(controls(host.tree, "dataset-example-input")[0]?.props.value).toBe(draftInput);
    expect(controls(host.tree, "dataset-example-output")[0]?.props.value).toBe(draftOutput);
  });

  it("lets Escape dismiss the sheet and leaves ordinary text editing alone", async () => {
    const { target, actions } = entryKeys();
    const { host } = await setup(); await fill(host);
    for (const [key, modifier] of [["Escape", undefined], ["Enter", undefined], ["a", "ctrlKey"],
      ["a", "metaKey"], ["z", "ctrlKey"], ["z", "metaKey"]] as const) {
      const event = keyEvent(key, modifier);
      bubbleKey(host, target, event);
      expect(event.defaultPrevented).toBe(false);
      expect(event.cancelBubble).toBe(false);
    }
    expect(actions.escape).toHaveBeenCalledOnce();
    expect(actions.primary).not.toHaveBeenCalled();
    expect(actions.cancel).not.toHaveBeenCalled();
  });

  it.each(["", " \n "])("omits a blank optional reference output (%j) from the request", async (output) => {
    const { host, api } = await setup(); await fill(host, draftInput, output); submit(host); await host.settle();
    expect(api.addDatasetRow).toHaveBeenCalledExactlyOnceWith("examples", { input: JSON.parse(draftInput) });
    const request = api.addDatasetRow.mock.calls[0]![1];
    expect(Object.hasOwn(request, "output")).toBe(false);
  });

  it("sends one write for rapid repeated submissions before and after a render", async () => {
    const { host, api } = await setup(); await fill(host);
    const pending = deferred<StudioDatasetRowAdded>(); api.addDatasetRow.mockReturnValueOnce(pending.promise);
    const send = form(host).props.onSubmit!;
    send({ preventDefault() {} }); send({ preventDefault() {} }); host.render(); submit(host);
    expect(api.addDatasetRow).toHaveBeenCalledTimes(1);
    expect(controls(host.tree, "dataset-example-save")[0]?.props.disabled).toBe(true);
    pending.resolve(added); await host.settle();
    expect(api.addDatasetRow).toHaveBeenCalledTimes(1);
  });

  it("keeps both drafts and the error after a failed save, then permits retry", async () => {
    const { host, api } = await setup(); await fill(host);
    api.addDatasetRow.mockRejectedValueOnce(new Error("Could not save: disk full"));
    submit(host); await host.settle();
    expect(html(host)).toContain("Could not save: disk full");
    expect(html(host)).toContain('role="alert"');
    expect(controls(host.tree, "dataset-example-input")[0]?.props.value).toBe(draftInput);
    expect(controls(host.tree, "dataset-example-output")[0]?.props.value).toBe(draftOutput);
    expect(controls(host.tree, "dataset-example-save")[0]?.props.disabled).toBe(false);
    submit(host); await host.settle();
    expect(api.addDatasetRow).toHaveBeenCalledTimes(2);
    expect(controls(host.tree, "dataset-row")).toHaveLength(1);
    expect(html(host)).not.toContain("disk full");
  });

  it.each([{ rows: [] }, { rows: [row] }])("offers no Add example form or write guidance in read-only mode ($rows)", async ({ rows }) => {
    const { host, api } = await setup(true, rows);
    expect(controls(host.tree, "dataset-example-form")).toHaveLength(0);
    expect(html(host)).not.toMatch(/Add example|Keep as a test/);
    expect(api.addDatasetRow).not.toHaveBeenCalled();
  });
});
