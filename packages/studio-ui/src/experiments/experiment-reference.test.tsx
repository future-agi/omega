// Reference outputs in the Tests sheet: each result shows the turn's answer beside the row's reference output (the
// existing read-only value view); a row an answer-matches-reference check could not score says "Not scored: no
// reference output", never "Did not run"; Compare shows both test runs' answers side by side with the reference, and
// offers "Got worse" (only when some test got worse) to list just those. The reference check is offered only when a
// test has a reference output.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  StudioClient, StudioCompareRow, StudioExperiment, StudioExperimentComparison, StudioExperimentResult, StudioExperimentSummary
} from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { checkWords } from "./check-words.js";
import { ExperimentCompare } from "./ExperimentCompare.js";
import { ExperimentForm } from "./ExperimentForm.js";
import { ExperimentResults } from "./ExperimentResults.js";
import { DEFAULT_EVALUATOR_FORM, evaluatorsOf, REFERENCE_CHOICE } from "./evaluator-choices.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.clearAllMocks(); });

const AT = "2026-11-18T00:00:00.000Z";
const result = (index: number, patch: Partial<StudioExperimentResult>): StudioExperimentResult => ({
  index, rowId: `row_${index}`, status: "scored", runId: `run_${index}`, runStatus: "succeeded", score: 1, passed: true, judges: [], error: null, ...patch
});
const MATCHES = { kind: "output.exact", usesReference: true } as const;
const summary = (id: string, name: string): StudioExperimentSummary => ({
  protocol: "studio-experiments/1", id, name, dataset: "orders", entryId: "triage", preset: null, status: "completed",
  total: 3, done: 3, scored: 2, passed: 1, score: 0.5, createdAt: AT, updatedAt: AT, endedAt: AT, problem: null
});
const experiment = (results: readonly StudioExperimentResult[]): StudioExperiment => ({
  ...summary("experiment_1", "orders · as written"), evaluators: [MATCHES], results
});
const html = (node: ReactNode) => renderToStaticMarkup(<>{node}</>);
const lines = (markup: string, className: string) => markup.split(`<li class="${className}"`).slice(1);

describe("ExperimentResults with reference outputs", () => {
  it("shows each row's answer and its reference output, and a row with no reference says so", () => {
    const markup = html(<ExperimentResults openRun={() => undefined} rows={[]} experiment={experiment([
      result(0, { output: "Order A-1001 is on its way.", reference: "Order A-1001 is on its way.", judges: [{ id: "output.exact", kind: "output.exact", score: 1, passed: true, required: true, weight: 1, reason: "Workflow output matched exactly." }] }),
      result(1, { output: { lane: "fast" }, score: 0, passed: false, reference: { lane: "slow" } }),
      result(2, { output: "Your order is on its way." })
    ])} />);
    const rows = lines(markup, "experiment-result");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('data-testid="experiment-result-output"');
    expect(rows[0]).toContain('data-testid="experiment-result-reference"');
    expect(rows[0]!.match(/Order A-1001 is on its way\./g)).toHaveLength(2);
    expect(rows[0]).toContain("The answer matches the reference output");
    expect(rows[1]).toContain("fast");
    expect(rows[1]).toContain("slow");
    expect(rows[2]).toContain("Your order is on its way.");
    expect(rows[2]).not.toContain('data-testid="experiment-result-reference"');
    expect(rows[2]).toContain("No reference output");
  });

  it("a row not scored for want of a reference says so, with its answer, never \"Did not run\"", () => {
    const markup = html(<ExperimentResults openRun={() => undefined} rows={[]} experiment={experiment([
      result(0, { status: "failed", score: null, passed: null, notScored: "no_reference", output: "Your order is on its way.", error: "Not scored: no reference output for this row." })
    ])} />);
    expect(markup).toContain("Not scored: no reference output");
    expect(markup).not.toContain("Did not run");
    expect(markup).toContain("Your order is on its way.");
    expect(markup).toContain('data-testid="experiment-run-link"');
  });

  it("a row that ended without a run says it has no answer, never that one is still coming", () => {
    const markup = html(<ExperimentResults openRun={() => undefined} rows={[]} experiment={experiment([
      result(0, { status: "failed", runId: null, runStatus: null, score: null, passed: null, reference: "Order A-1001 is on its way.", error: "The entry could not run." })
    ])} />);
    expect(markup).toContain("No answer");
    expect(markup).not.toContain("No answer yet");
    expect(markup).not.toContain("Open this turn to see its answer");
  });

  it("a row from before outputs were kept shows neither block (nothing to show)", () => {
    const markup = html(<ExperimentResults openRun={() => undefined} rows={[]} experiment={experiment([result(0, {})])} />);
    expect(markup).not.toContain('data-testid="experiment-result-output"');
    expect(markup).not.toContain("No reference output");
  });

  it("check words for a reference check say what it compared", () => {
    const judge = (passed: boolean, kind: "output.exact" | "output.contains") => ({ kind, passed, reason: "" });
    expect(checkWords(judge(true, "output.exact"), MATCHES, undefined)).toBe("The answer matches the reference output");
    expect(checkWords(judge(false, "output.exact"), MATCHES, undefined)).toBe("The answer does not match the reference output");
    const contains = { kind: "output.contains", usesReference: true } as const;
    expect(checkWords(judge(true, "output.contains"), contains, undefined)).toBe("The answer contains the reference output");
    expect(checkWords(judge(false, "output.contains"), contains, undefined)).toBe("The answer does not contain the reference output");
  });
});

type Props = { children?: ReactNode; "data-testid"?: string; "aria-pressed"?: boolean; onChange?: (event: { target: { value: string } }) => void };
function find(node: ReactNode, id: string): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (child.props["data-testid"] === id) found.push(child);
    found.push(...find(child.props.children, id));
  });
  return found;
}

const compareRow = (rowId: string, direction: StudioCompareRow["direction"], before: unknown, after: unknown, reference?: unknown): StudioCompareRow => ({
  rowId, direction,
  baseline: { runId: `${rowId}-a`, passed: direction !== "improved", score: direction === "improved" ? 0 : 1, output: before as never },
  candidate: { runId: `${rowId}-b`, passed: direction !== "regressed", score: direction === "regressed" ? 0 : 1, output: after as never },
  ...(reference === undefined ? {} : { reference: reference as never })
});
const comparison = (rows: readonly StudioCompareRow[]): StudioExperimentComparison => ({
  protocol: "studio-experiments/1", baselineId: "experiment_0", candidateId: "experiment_1", entryId: "triage", dataset: "orders",
  baselinePreset: null, candidatePreset: null, status: "regressed", verdict: "worse", summary: "", improvements: 0, regressions: 1,
  criticalRegressions: 0, changes: [], rows, generatedAt: AT
});

async function compareHost(rows: readonly StudioCompareRow[]) {
  const api = { compareExperiments: vi.fn(async (): Promise<StudioExperimentComparison> => comparison(rows)) } satisfies Pick<StudioClient, "compareExperiments">;
  connectionState.connection.call.mockImplementation((call: (client: typeof api) => unknown) => call(api));
  const host = new ActionHost(() => <ExperimentCompare experiment={summary("experiment_1", "Vague")} others={[summary("experiment_0", "Precise")]} rows={[]} />);
  hosts.push(host);
  find(host.tree, "compare-with")[0]!.props.onChange!({ target: { value: "experiment_0" } });
  host.render();
  await host.settle();
  return host;
}

describe("ExperimentCompare with outputs and the reference", () => {
  it("shows both answers side by side with the reference, and Got worse lists just the tests that got worse", async () => {
    const host = await compareHost([
      compareRow("row_0", "regressed", "Order A-1001 is on its way.", "Your order is on its way.", "Order A-1001 is on its way."),
      compareRow("row_1", "unchanged", "Done.", "Done.", "Done."),
      compareRow("row_2", "improved", "No.", "Yes.")
    ]);
    const markup = html(host.tree);
    const rows = lines(markup, "experiment-result compare-row");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('data-testid="compare-output-before"');
    expect(rows[0]).toContain('data-testid="compare-output-after"');
    expect(rows[0]).toContain('data-testid="compare-reference"');
    expect(rows[0]).toContain("Your order is on its way.");
    expect(rows[0]!.match(/Order A-1001 is on its way\./g)).toHaveLength(2);
    expect(rows[2]).toContain("No reference output");
    // The filter is a two-way switch, all tests to begin with.
    expect(markup).toContain('data-testid="compare-filter"');
    expect(markup).toContain("Got worse (1)");
    click(host, "compare-filter-regressed");
    const filtered = lines(html(host.tree), "experiment-result compare-row");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toContain('data-row-id="row_0"');
    click(host, "compare-filter-all");
    expect(lines(html(host.tree), "experiment-result compare-row")).toHaveLength(3);
  });

  it("offers no filter when no test got worse, and no answer blocks for rows compared before answers were kept", async () => {
    const host = await compareHost([
      { rowId: "row_0", direction: "unchanged", baseline: { runId: "a", passed: true, score: 1 }, candidate: { runId: "b", passed: true, score: 1 } }
    ]);
    const markup = html(host.tree);
    expect(markup).not.toContain('data-testid="compare-filter"');
    expect(markup).not.toContain('data-testid="compare-output-before"');
    expect(markup).not.toContain('data-testid="compare-reference"');
    expect(controls(host.tree, "compare-filter-regressed")).toHaveLength(0);
  });
});

describe("The reference check in the run form", () => {
  it("makes an output.exact judge that uses the reference", () => {
    expect(REFERENCE_CHOICE).toMatchObject({ id: "matches-reference", label: "Answer matches the reference output" });
    const form = { checked: new Set([...DEFAULT_EVALUATOR_FORM.checked, REFERENCE_CHOICE.id]), text: {} };
    expect(evaluatorsOf(form)).toEqual({ evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }, MATCHES] });
  });

  const form = (references: number | undefined) => {
    const api = {
      evaluators: { list: vi.fn(async () => ({ evaluators: [], total: 0 })) },
      presets: vi.fn(async (entryId: string): ReturnType<StudioClient["presets"]> => ({
        protocol: "studio-presets/1", entryId, presets: [], defaultPresetId: null, options: { agents: [], contextSchema: null, nodes: [], problems: [] }
      }))
    };
    connectionState.connection.call.mockImplementation((call: (client: typeof api) => unknown) => call(api));
    const host = new ActionHost(() => <ExperimentForm entryId="triage" dataset="orders" rows={3} {...(references === undefined ? {} : { references })} onStarted={() => undefined} />);
    hosts.push(host);
    return host;
  };

  it("is offered only when at least one test has a reference output", async () => {
    const offered = form(2); await offered.settle();
    expect(html(offered.tree)).toContain('data-judge="matches-reference"');
    const none = form(0); await none.settle();
    expect(html(none.tree)).not.toContain('data-judge="matches-reference"');
    const unknown = form(undefined); await unknown.settle();
    expect(html(unknown.tree)).not.toContain('data-judge="matches-reference"');
  });
});
