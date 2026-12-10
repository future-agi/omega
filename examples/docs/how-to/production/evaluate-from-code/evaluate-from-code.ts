// Score your own function over examples with your own scoring functions, from code.
import { connect, evaluate } from "@omega/sdk";
import type { EvaluatorArguments } from "@omega/sdk";

// A stand-in for a call to your own agent or model.
const answer = (question: string): string => ({ "2+2": "4", "3+3": "7" })[question] ?? "unknown";

// An evaluator gets { input, output, reference, example } and returns a score.
const exactMatch = ({ output, reference }: EvaluatorArguments) => ({ key: "exact_match", score: output === reference ? 1 : 0 });

export async function scoreLocalExamples() {
  const examples = [{ input: "2+2", reference: "4" }, { input: "3+3", reference: "6" }]; // (1)
  const run = await evaluate({ target: answer, data: examples, evaluators: [exactMatch], name: "arithmetic" });
  const { total, failed, evaluatorErrors, scores } = run.summary;
  return `${run.name}: ${total} examples, ${failed} failed, ${Object.keys(evaluatorErrors).length} evaluators failed, exact_match mean ${scores.exact_match!.mean}`;
}

export async function scoreADataset(url: string, token: string) {
  const client = connect(url, { token });
  const run = await evaluate({ target: answer, data: "arithmetic", client, evaluators: [exactMatch], concurrency: 2 }); // (1)
  const outputs = run.results.map((row) => `${String(row.example.id)}=${String(row.output)}`).join(" ");
  return `${run.summary.total} rows: ${outputs}`;
}

export async function startAndWait(url: string, token: string, entry: string) {
  const client = connect(url, { token });
  const started = await client.experiments.start({ dataset: "arithmetic", entry }); // (1)
  const experiment = await client.experiments.wait(started.id, { timeoutMs: 60_000 });
  const rows = experiment.results.map((row) => `row ${row.index}: ${row.status}, output ${String(row.output ?? "none")}, score ${row.score ?? "none"}`); // (2)
  return [`${experiment.id} ${experiment.status} (${experiment.done} of ${experiment.total} rows)`, ...rows].join("\n");
}
