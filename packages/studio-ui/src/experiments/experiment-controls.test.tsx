// The run form's controls: concurrency (1 to 16), repetitions (1 to 10) and a split. They are sent only when they differ
// from the defaults (one at a time, once each), the split choice is offered only when some test has a split, and a value
// out of range stops the form with a plain sentence.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioExperiment } from "@omega/studio-protocol/client";
import { ActionHost, type ControlProps } from "../presets/actions.test-helpers.js";
import { markupText } from "../testing/markup-text.js";
import { ExperimentForm } from "./ExperimentForm.js";
import { passMarkWords } from "./pass-mark.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); });
const AT = "2026-11-17T00:00:00.000Z";
const started: StudioExperiment = {
  protocol: "studio-experiments/1", id: "experiment-one", name: "lanes", dataset: "lanes", entryId: "router", preset: null,
  status: "running", total: 3, done: 0, scored: 0, passed: 0, score: null, createdAt: AT, updatedAt: AT, endedAt: null, problem: null,
  evaluators: [], results: []
};
function setup(splits?: readonly string[]) {
  const api = {
    evaluators: { list: vi.fn(async () => ({ evaluators: [], total: 0 })) },
    presets: vi.fn(async (entryId: string): ReturnType<StudioClient["presets"]> => ({
      protocol: "studio-presets/1", entryId, presets: [], defaultPresetId: null, options: { agents: [], contextSchema: null, nodes: [], problems: [] }
    })),
    startExperiment: vi.fn(async (_request: Parameters<StudioClient["startExperiment"]>[0]): Promise<StudioExperiment> => started)
  };
  connectionState.connection.call.mockImplementation((call: (client: typeof api) => unknown) => call(api));
  const Form = ExperimentForm as unknown as (props: Record<string, unknown>) => ReactElement;
  const host = new ActionHost(() => <Form entryId="router" dataset="lanes" rows={3} onStarted={vi.fn()} {...(splits === undefined ? {} : { splits })} />);
  hosts.push(host);
  return { host, api };
}
type Props = ControlProps & { checked?: boolean; value?: string; onSubmit?: (event: { preventDefault(): void }) => void };
function elements(node: ReactNode): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => { if (isValidElement<Props>(child)) found.push(child, ...elements(child.props.children)); });
  return found;
}
const find = (host: ActionHost, id: string) => elements(host.tree).find((item) => item.props["data-testid"] === id);
function set(host: ActionHost, id: string, value: string) {
  const control = find(host, id);
  expect(control, `control ${id}`).toBeDefined();
  control!.props.onChange!({ target: { value, checked: false } }); host.render();
}
async function submit(host: ActionHost) { find(host, "experiment-form")!.props.onSubmit!({ preventDefault() {} }); await host.settle(); }

describe("Experiment form controls", () => {
  it("shows concurrency and repetitions at their defaults (1 and 1), and sends neither while they are", async () => {
    const { host, api } = setup(); await host.settle();
    expect(find(host, "experiment-concurrency")?.props.value).toBe("1");
    expect(find(host, "experiment-repetitions")?.props.value).toBe("1");
    await submit(host);
    expect(api.startExperiment).toHaveBeenCalledExactlyOnceWith({
      dataset: "lanes", entry: "router", preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    });
  });

  it("sends concurrency and repetitions once they are changed", async () => {
    const { host, api } = setup(); await host.settle();
    set(host, "experiment-concurrency", "4"); set(host, "experiment-repetitions", "3");
    await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0]).toMatchObject({ concurrency: 4, repetitions: 3 });
    expect(api.startExperiment.mock.calls[0]?.[0]).not.toHaveProperty("split");
  });

  it("offers a split choice only when some test has a split, and sends the one chosen", async () => {
    const none = setup([]); await none.host.settle();
    expect(find(none.host, "experiment-split")).toBeUndefined();
    const { host, api } = setup(["test", "train"]); await host.settle();
    expect(find(host, "experiment-split")?.props.value).toBe("");
    expect(renderToStaticMarkup(<>{host.tree}</>)).toContain(">test<");
    set(host, "experiment-split", "test");
    await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0]).toMatchObject({ split: "test" });
  });

  it("a value out of range or not a whole number stops the form with a sentence, and nothing is sent", async () => {
    const { host, api } = setup(); await host.settle();
    set(host, "experiment-concurrency", "17"); await submit(host);
    expect(api.startExperiment).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(<>{host.tree}</>)).toContain("Run at most 16 tests at once");
    set(host, "experiment-concurrency", "2"); set(host, "experiment-repetitions", "0"); await submit(host);
    expect(api.startExperiment).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(<>{host.tree}</>)).toContain("Repeat each test 1 to 10 times");
    set(host, "experiment-repetitions", "2.5"); await submit(host);
    expect(api.startExperiment).not.toHaveBeenCalled();
  });

  it("with two checks or more, asks how many a test needs, and sends that part of them as the pass mark", async () => {
    const { host, api } = setup(); await host.settle();
    const check = (judge: string, checked: boolean) => {
      elements(host.tree).find((item) => item.props["data-testid"] === "experiment-judge" && (item.props as Record<string, unknown>)["data-judge"] === judge)!
        .props.onChange!({ target: { value: "", checked } });
      host.render();
    };
    const choices = () => elements(find(host, "experiment-pass-mark")).filter((item) => item.type === "option").map((item) => markupText(renderToStaticMarkup(item)));
    expect(find(host, "experiment-pass-mark")).toBeUndefined();
    check("no-failed-steps", true);
    expect(choices()).toEqual(["both checks pass", "at least 1 of the 2 pass"]);
    await submit(host);
    expect(api.startExperiment.mock.calls[0]?.[0]).not.toHaveProperty("passMark");
    check("output-contains", true);
    elements(host.tree).find((item) => item.props["data-testid"] === "experiment-judge-text")!.props.onChange!({ target: { value: "Friday", checked: false } }); host.render();
    expect(choices()).toEqual(["all 3 checks pass", "at least 2 of the 3 pass", "at least 1 of the 3 pass"]);
    set(host, "experiment-pass-mark", "2"); await submit(host);
    expect(api.startExperiment.mock.calls[1]?.[0]).toMatchObject({ passMark: 2 / 3 });
    // With one check taken away again, two of two are all of them.
    check("output-contains", false); await submit(host);
    expect(api.startExperiment.mock.calls[2]?.[0]).not.toHaveProperty("passMark");
  });

  it("the results say the pass mark, as checks where it is a whole number of them", () => {
    expect(passMarkWords({ passMark: 2 / 3 }, 3)).toBe("Passes with 2 of 3 checks");
    expect(passMarkWords({ passMark: 0.8 }, 3)).toBe("Passes at 80 % of the score");
    expect(passMarkWords({ passMark: 1 }, 3)).toBeUndefined();
    expect(passMarkWords({}, 3)).toBeUndefined();
  });
});
