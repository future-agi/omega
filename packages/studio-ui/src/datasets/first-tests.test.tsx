// @vitest-environment jsdom
// An agent without tests: its first ones can be imported or written in the sheet, and Tests… is offered for that. And a test
// run that goes on can be stopped. Real React in jsdom, a stubbed client; not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioDatasetSummary, StudioExperiment } from "@omega/studio-protocol/client";
import { ExperimentShown } from "../experiments/ExperimentShown.js";
import { DatasetsSheet } from "./DatasetsSheet.js";

const state = vi.hoisted(() => ({
  connection: { call: vi.fn(), info: undefined },
  epoch: 1,
  gate: { kind: "ready" },
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => state,
  useOptionalConnection: () => state,
}));
vi.mock("./DatasetView.js", () => ({
  DatasetView: ({
    name,
    unclaimed,
  }: {
    readonly name: string;
    readonly unclaimed?: { readonly agent: string; readonly claim: () => void };
  }) => (
    <>
      <p data-testid="set-shown">{name}</p>
      {unclaimed !== undefined && (
        <button type="button" data-testid="claim" onClick={unclaimed.claim}>
          {unclaimed.agent}
        </button>
      )}
    </>
  ),
}));
vi.mock("../experiments/ExperimentCompare.js", () => ({ ExperimentCompare: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const show = async (view: ReactElement) => {
  await act(async () => root.render(view));
  await settle();
};
const at = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const press = async (id: string) => {
  await act(async () => at(id)!.click());
  await settle();
};
const type = (id: string, value: string) =>
  act(async () => {
    const field = at<HTMLInputElement | HTMLTextAreaElement>(id)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("the first tests of an agent", () => {
  const set = (name: string, entries: readonly string[] = []) =>
    ({ name, rows: 2, entries, updatedAt: null }) as StudioDatasetSummary;
  function api(...before: StudioDatasetSummary[]) {
    let sets = before;
    const client = {
      datasets: vi.fn(async () => ({
        protocol: "studio-datasets/1",
        location: null,
        datasets: sets,
      })),
      addDatasetRows: vi.fn(async (name: string, _text: string, _format: string) => {
        sets = [...sets, set(name)];
        return { protocol: "studio-datasets/1", dataset: name, added: [{}, {}], rows: 2 };
      }),
      entries: vi.fn(async () => ({ entries: ["router", "billing"].map((id) => ({ id })) })),
    };
    state.connection.call.mockImplementation((call: (value: typeof client) => unknown) =>
      call(client),
    );
    return client;
  }
  const choices = () =>
    [...host.querySelectorAll<HTMLElement>('[data-testid="dataset-choice"]')].map(
      (item) => item.dataset.dataset,
    );

  it("are kept in a file with the agent's name, which is shown then", async () => {
    const client = api();
    await show(<DatasetsSheet entryId="router" agent="Router" close={() => undefined} />);
    expect(at("tests-empty")!.textContent).toBe(
      "No tests yet. Open a step of a turn and choose Keep as a test, or add the first ones here.",
    );
    expect(at("tests-first-name")!.textContent).toBe(
      "They are kept in router.jsonl. By that name they stay with this agent.",
    );
    expect(at("dataset-example-form")).not.toBeNull();
    await press("dataset-import-open");
    await type("dataset-import-text", '{"input":1}\n{"input":2}\n');
    await act(async () => at<HTMLFormElement>("dataset-import-form")!.requestSubmit());
    await settle();
    expect(client.addDatasetRows).toHaveBeenCalledExactlyOnceWith(
      "router",
      '{"input":1}\n{"input":2}\n',
      "jsonl",
    );
    expect(at("set-shown")!.textContent).toBe("router");
    expect(at("claim")).toBeNull();
    expect(at("tests-first")).toBeNull();
  });

  it("of one agent are not another one's, which is offered its own", async () => {
    const client = api(set("router"), set("router--2"), set("kept", ["router"]));
    await show(<DatasetsSheet entryId="billing" agent="Billing" close={() => undefined} />);
    expect(choices()).toEqual([]);
    expect(at("tests-open")).toBeNull();
    expect(at("tests-first-name")!.textContent).toContain("billing.jsonl");
    await press("dataset-import-open");
    await type("dataset-import-text", '{"input":1}\n');
    await act(async () => at<HTMLFormElement>("dataset-import-form")!.requestSubmit());
    await settle();
    expect(client.addDatasetRows).toHaveBeenCalledExactlyOnceWith(
      "billing",
      '{"input":1}\n',
      "jsonl",
    );
    await show(<DatasetsSheet key="router" entryId="router" close={() => undefined} />);
    expect(choices()).toEqual(["router", "router--2", "kept"]);
  });

  it("do not go into a file of that name with another agent's tests in it", async () => {
    api(set("billing", ["router"]));
    await show(<DatasetsSheet entryId="billing" close={() => undefined} />);
    expect(at("tests-first-name")!.textContent).toContain("billing--2.jsonl");
  });

  it("of nobody are shown apart, and belong to the agent only after somebody says so", async () => {
    api(set("old"), set("older"));
    await show(<DatasetsSheet entryId="billing" agent="Billing" close={() => undefined} />);
    // Its own first ones are offered beside them, and none of them is chosen by itself.
    expect(at("tests-first")).not.toBeNull();
    expect(at("tests-open")!.textContent).toBe("These name no agent:");
    expect(choices()).toEqual(["old", "older"]);
    expect(at("set-shown")).toBeNull();
    await press("dataset-choice");
    expect(at("set-shown")!.textContent).toBe("old");
    expect(at("claim")!.textContent).toBe("Billing");
    await press("claim");
    expect(at("claim")).toBeNull();
    expect(at("set-shown")!.textContent).toBe("old");
    // And back to its own first ones.
    expect(at("tests-own")!.textContent).toBe("First tests of Billing");
    expect(at("tests-own")!.getAttribute("aria-pressed")).toBe("false");
    await press("tests-own");
    expect(at("tests-first")).not.toBeNull();
    expect(at("set-shown")).toBeNull();
    expect(at("tests-own")!.getAttribute("aria-pressed")).toBe("true");
  });

  it("are not offered where nothing can be changed", async () => {
    api();
    await show(
      <DatasetsSheet
        entryId="router"
        close={() => undefined}
        readOnly="Running them needs Router to run here."
      />,
    );
    expect(at("tests-empty")!.textContent).toBe("No tests yet.");
    expect(at("tests-first")).toBeNull();
  });
});

describe("a test run that goes on", () => {
  const AT = "2026-12-25T00:00:00.000Z";
  const running = {
    protocol: "studio-experiments/1",
    id: "experiment-one",
    name: "lanes",
    dataset: "lanes",
    entryId: "router",
    preset: null,
    status: "running",
    total: 30,
    done: 2,
    scored: 2,
    passed: 2,
    score: null,
    createdAt: AT,
    updatedAt: AT,
    endedAt: null,
    problem: null,
    evaluators: [],
    results: [],
  } as unknown as StudioExperiment;
  const cancelled = { ...running, status: "cancelled", endedAt: AT } as StudioExperiment;
  const shown = (experiment: StudioExperiment) => (
    <ExperimentShown experiment={experiment} others={[]} rows={[]} openRun={() => undefined} />
  );

  it("is stopped with one press, says so, and keeps the keyboard", async () => {
    let answer = (_value: StudioExperiment) => undefined as void;
    const client = {
      cancelExperiment: vi.fn(
        (_id: string) =>
          new Promise<StudioExperiment>((resolve) => {
            answer = resolve;
          }),
      ),
    };
    state.connection.call.mockImplementation((call: (value: typeof client) => unknown) =>
      call(client),
    );
    await show(shown(running));
    expect(at("experiment-stop")!.textContent).toBe("Stop this test run");
    await press("experiment-stop");
    expect(client.cancelExperiment).toHaveBeenCalledExactlyOnceWith("experiment-one");
    expect(at("experiment-stop")).toBeNull();
    expect(at("experiment-stopping")!.textContent).toBe("Stopping…");
    expect(document.activeElement).toBe(at("experiment-stopping"));
    await act(async () => answer(cancelled));
    await show(shown(cancelled));
    expect(at("experiment-stopping")!.textContent).toBe(
      "Stopped. The tests that had ended keep their results. A step that was running may still end.",
    );
    expect(at("experiment-status")!.textContent).toBe("Stopped");
  });

  it("can be stopped again when the first try failed, and the page says why", async () => {
    state.connection.call.mockRejectedValue(new Error("Studio is not reachable"));
    await show(shown(running));
    await press("experiment-stop");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Studio is not reachable");
    expect(at("experiment-stop")).not.toBeNull();
  });

  it.each(["completed", "interrupted"] as const)("offers no Stop once it is %s", async (status) => {
    await show(shown({ ...running, status }));
    expect(at("experiment-stop")).toBeNull();
    expect(at("experiment-stopping")).toBeNull();
  });

  // The server counts every test of a stopped run as done, and says why one has no score in its own words (runner.ts, store.ts).
  it("counts only the tests with a score once it was stopped, and says of the others what became of them", async () => {
    const result = (index: number, more: object) => ({
      index,
      rowId: `row_${index}`,
      runId: null,
      status: "failed",
      score: null,
      passed: null,
      judges: [],
      error: null,
      ...more,
    });
    const stopped = {
      ...running,
      status: "cancelled",
      done: 4,
      total: 4,
      scored: 1,
      problem: "Experiment cancelled (1 of 4 done before cancel).",
      results: [
        result(0, { status: "scored", score: 1, passed: true, runId: "run_a" }),
        result(1, { runId: "run_b", error: "Experiment was cancelled." }),
        result(2, { error: "Experiment was cancelled before this row ran." }),
        result(3, { error: "The model refused the key." }),
      ],
    } as unknown as StudioExperiment;
    await show(shown(stopped));
    expect(at("experiment-done")!.textContent).toBe("1 of 4 scored");
    expect(at("experiment-stopping")!.textContent).toBe(
      "Stopped. The tests that had ended keep their results. A step that was running may still end.",
    );
    expect(document.activeElement).toBe(document.body);
    expect(host.textContent).not.toMatch(/Experiment|this row|cancel/);
    expect(
      [...host.querySelectorAll(".experiment-result-error")].map((item) => [
        item.textContent,
        item.classList.contains("problem"),
      ]),
    ).toEqual([
      ["It was running when the test run was stopped.", false],
      ["It had not started when the test run was stopped.", false],
      ["The model refused the key.", true],
    ]);
    expect(
      [...host.querySelectorAll(".experiment-result-score")].map((item) => item.textContent),
    ).toEqual(["1.00 · passed", "Stopped", "Did not run", "Did not run"]);
  });
});
