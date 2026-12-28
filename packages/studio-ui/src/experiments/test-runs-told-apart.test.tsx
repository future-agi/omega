// @vitest-environment jsdom
// Test runs of one set can be told apart, the open list follows them, and Compare says first how many tests got worse. Real React
// in jsdom, a stubbed client; not browser evidence.
import type { StudioExperiment, StudioExperimentSummary } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatasetView } from "../datasets/DatasetView.js";
import { ExperimentCompare } from "./ExperimentCompare.js";
import { ExperimentResults } from "./ExperimentResults.js";

const state = vi.hoisted(() => ({
  connection: { call: vi.fn(), info: undefined },
  epoch: 1,
  gate: { kind: "ready" },
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => state,
  useOptionalConnection: () => state,
}));
vi.mock("./ExperimentForm.js", () => ({ ExperimentForm: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-26T12:00:00Z") });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const show = async (view: ReactElement) => {
  await act(async () => root.render(view));
  await pass(0);
};
const texts = (id: string) =>
  [...host.querySelectorAll(`[data-testid="${id}"]`)].map((item) => item.textContent);

const run = (
  id: string,
  createdAt: string,
  more: Partial<StudioExperimentSummary> = {},
): StudioExperimentSummary => ({
  protocol: "studio-experiments/1",
  id,
  name: "orders · as written",
  dataset: "orders",
  entryId: "triage",
  preset: null,
  status: "completed",
  total: 3,
  done: 3,
  scored: 3,
  passed: 3,
  score: 1,
  createdAt,
  updatedAt: createdAt,
  endedAt: createdAt,
  problem: null,
  ...more,
});

describe("this agent's test runs in the Tests sheet", () => {
  const api = (...reads: Array<readonly StudioExperimentSummary[] | Error>) => {
    let at = 0;
    const experiments = vi.fn(async () => {
      const read = reads[Math.min(at++, reads.length - 1)]!;
      if (read instanceof Error) throw read;
      return { protocol: "studio-experiments/1", experiments: read };
    });
    const client = {
      experiments,
      dataset: async () => ({
        protocol: "studio-datasets/1",
        name: "orders",
        location: null,
        rows: [],
      }),
    };
    state.connection.call.mockImplementation((call: (value: typeof client) => unknown) =>
      call(client),
    );
    return experiments;
  };
  const view = (
    <DatasetView
      entryId="triage"
      name="orders"
      experimentId={undefined}
      chooseExperiment={() => undefined}
      openRun={() => undefined}
    />
  );
  const going = { status: "running", done: 0, scored: 0, passed: 0, score: null } as const;

  it("says when each one started", async () => {
    api([run("b", "2026-12-26T11:40:00Z"), run("a", "2026-12-24T11:10:00Z")]);
    await show(view);
    const [later, earlier] = texts("experiment-row-started");
    expect(later).toMatch(/^\d{1,2}:40\s[AP]M$/);
    expect(earlier).toMatch(/^Dec 2\d, \d{1,2}:10\s[AP]M$/);
    const time = host.querySelector('[data-testid="experiment-row-started"]')!;
    expect(time.getAttribute("datetime")).toBe("2026-12-26T11:40:00Z");
  });

  it("follows a running one until it has ended, and then reads no more", async () => {
    const started = run("a", "2026-12-26T11:59:00Z", going);
    const read = api([started], [{ ...started, done: 2 }], [run("a", "2026-12-26T11:59:00Z")]);
    await show(view);
    expect(texts("experiment-row")[0]).toContain("0 of 3 · running");
    await pass(2_000);
    expect(texts("experiment-row")[0]).toContain("2 of 3 · running");
    await pass(2_000);
    expect(texts("experiment-row")[0]).toMatch(/3 of 3 · mean 1\.00$/);
    expect(read).toHaveBeenCalledTimes(3);
    await pass(60_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("keeps the list when one read fails, and reads it again", async () => {
    const started = run("a", "2026-12-26T11:59:00Z", going);
    api([started], new Error("offline"), [run("a", "2026-12-26T11:59:00Z")]);
    await show(view);
    await pass(2_000);
    expect(texts("experiment-row")[0]).toContain("0 of 3 · running");
    await pass(10_000);
    expect(texts("experiment-row")[0]).toContain("3 of 3 · mean 1.00");
  });
});

describe("Compare with", () => {
  const side = (passed: boolean, score: number) => ({ runId: "run", passed, score });
  const compared = (rows: ReadonlyArray<readonly [string, number, number]>, verdict: string) => ({
    protocol: "studio-experiments/1",
    baselineId: "a",
    candidateId: "c",
    entryId: "triage",
    dataset: "orders",
    baselinePreset: null,
    candidatePreset: null,
    status: "changed",
    verdict,
    summary: "",
    improvements: 0,
    regressions: 0,
    criticalRegressions: 0,
    changes: [],
    generatedAt: "2026-12-26T12:00:00Z",
    withinNoise: true,
    noise: {
      withinNoise: true,
      scoreDelta: -0.05,
      noiseFloor: 0.176,
      sampleSize: 10,
      standardError: 0.09,
      reason: "Score delta -0.050 is within noise (±0.176 across 10 rows, SE 0.090).",
    },
    rows: rows.map(([direction, from, to], index) => ({
      rowId: `row_${index}`,
      direction,
      baseline: side(from === 1, from),
      candidate: side(to === 1, to),
    })),
  });
  const choose = async (
    others: readonly StudioExperimentSummary[],
    comparison: ReturnType<typeof compared>,
  ) => {
    const client = { compareExperiments: async () => comparison };
    state.connection.call.mockImplementation((call: (value: typeof client) => unknown) =>
      call(client),
    );
    const candidate = run("c", "2026-12-26T11:50:00Z");
    await show(
      <ExperimentCompare experiment={candidate} others={[candidate, ...others]} rows={[]} />,
    );
    const select = host.querySelector<HTMLSelectElement>('[data-testid="compare-with"]')!;
    const options = [...select.options].slice(1).map((option) => option.textContent);
    await act(async () => {
      select.value = others.at(-1)!.id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await pass(0);
    return options;
  };

  it("offers each test run with its time and mean score, two of one minute with their seconds", async () => {
    const options = await choose(
      [
        run("d", "2026-12-26T11:20:41Z"),
        run("b", "2026-12-26T11:20:09Z"),
        run("a", "2026-12-26T10:15:00Z", { score: 0.5 }),
      ],
      compared([["unchanged", 1, 1]], "same"),
    );
    expect(options[0]).toMatch(/^orders · as written · .*:20:41\s[AP]M · mean 1\.00$/);
    expect(options[1]).toMatch(/^orders · as written · .*:20:09\s[AP]M · mean 1\.00$/);
    expect(options[2]).toMatch(/^orders · as written · \d{1,2}:15\s[AP]M · mean 0\.50$/);
    expect(texts("compare-verdict")[0]).toMatch(/Same as orders · as written · \d{1,2}:15\s[AP]M$/);
  });

  it("says first how many tests got worse, and calls none of it noise", async () => {
    await choose(
      [run("a", "2026-12-26T10:15:00Z")],
      compared(
        [
          ["regressed", 1, 0],
          ["regressed", 1, 0],
          ["improved", 0, 1],
        ],
        "mixed",
      ),
    );
    expect(texts("compare-verdict")[0]).toMatch(/^2 tests got worse\. Mixed against orders/);
    expect(texts("compare-within-noise-badge")).toEqual([]);
    expect(texts("compare-within-noise")[0]).toContain(
      "That says nothing about the tests that got worse",
    );
    expect(host.textContent).not.toMatch(/SE 0|±/);
  });

  it("keeps the note on noise when no test got worse", async () => {
    await choose([run("a", "2026-12-26T10:15:00Z")], compared([["improved", 0, 1]], "better"));
    expect(texts("compare-verdict")[0]).toMatch(/^Better than orders/);
    expect(texts("compare-worse")).toEqual([]);
    expect(texts("compare-within-noise-badge")).toEqual(["Within noise"]);
  });
});

describe("a test run with tests that wait for a person", () => {
  const results = (statuses: readonly string[]) =>
    statuses.map((status, index) => ({
      index,
      rowId: `row_${index}`,
      runId: `run_${index}`,
      runStatus: null,
      status,
      score: status === "scored" ? 1 : null,
      passed: status === "scored" ? true : null,
      judges: [],
      error: null,
    }));
  const shown = (statuses: readonly string[]) => {
    const done = statuses.filter((status) => status === "scored").length;
    const experiment = {
      ...run("a", "2026-12-26T11:59:00Z", { status: "running", done, total: statuses.length }),
      evaluators: [],
      results: results(statuses),
    } as unknown as StudioExperiment;
    return show(<ExperimentResults experiment={experiment} rows={[]} openRun={() => undefined} />);
  };

  it("says how many wait while the others run, and that it waits itself once only those are left", async () => {
    await shown(["waiting", "scored", "running", "pending"]);
    expect(texts("experiment-status")).toEqual(["Running"]);
    expect(texts("experiment-waiting")).toEqual(["1 waits for you"]);
    await shown(["waiting", "scored", "waiting", "scored"]);
    expect(texts("experiment-status")).toEqual(["Waiting for you"]);
    expect(texts("experiment-waiting")).toEqual(["2 wait for you"]);
    await shown(["scored", "running"]);
    expect(texts("experiment-waiting")).toEqual([]);
  });
});
