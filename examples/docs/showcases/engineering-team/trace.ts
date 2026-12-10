// Showcase "An engineering team of agents": the team's trace. Each run appends one JSON line per
// event to trace.jsonl as it happens, so the trace of a killed run survives it. `report` reads the
// trace, the verified memory and the promotion ledger back, and prints them grouped by subtask.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPromotionLedger } from "@omega/core";

/** One trace line: the run that wrote it, the subtask it is about, the kind of event, the text. */
export interface TraceEntry {
  readonly run: string;
  readonly node: string;
  readonly kind: string;
  readonly text: string;
}

export type TeamLog = (entry: Omit<TraceEntry, "run">) => void;

/** A log that appends to `file`, tagging every line with `run`. */
export function teamLog(file: string, run: string): TeamLog {
  return (entry) => appendFileSync(file, `${JSON.stringify({ run, ...entry })}\n`);
}

export function readTrace(file: string): TraceEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const SHOWN = new Set(["approval", "ci", "crew", "recall", "merge", "abandon", "result"]);

/** The trace of every run in `dir` by subtask, then the spend per ledger and the ledger's state. */
export function report(dir: string): string[] {
  const trace = readTrace(join(dir, "trace.jsonl"));
  const firstRun = trace.find((entry) => entry.kind === "plan")?.run;
  const plan = trace.filter((entry) => entry.kind === "plan" && entry.run === firstRun);
  const fanOut = trace.find((entry) => entry.kind === "fanout" && entry.run === firstRun);
  const names = plan.map((entry) => entry.text.split("\t")[0]!);
  const lines = [`plan: ${plan.length} subtasks; fan-out ${fanOut?.text ?? "not decided"}`];
  for (const entry of plan) {
    const [name, owner, ...files] = entry.text.split("\t");
    lines.push(`  ${name!.padEnd(13)} ${owner!.padEnd(10)} ${files.join(", ")}`);
  }
  for (const name of ["plan", ...names, "feature"]) {
    if (name !== "plan") lines.push(name);
    for (const entry of trace) {
      if (entry.node !== name || !SHOWN.has(entry.kind)) continue;
      const [first, ...more] = entry.text.split("\n");
      lines.push(`  run ${entry.run}  ${first}`, ...more.map((line) => `          ${line}`));
    }
  }
  lines.push("spend by ledger, all runs (placeholder rates):");
  const spend = (label: string, charges: readonly TraceEntry[]) => {
    const usd = charges.reduce((sum, entry) => sum + Number(entry.text), 0);
    const calls = `${charges.length} call${charges.length === 1 ? "" : "s"}`;
    lines.push(`  ${label.padEnd(20)} ${calls.padStart(8)}  $${usd.toFixed(6)}`);
  };
  for (const name of ["planner", ...names]) {
    spend(`budget:${name}`, trace.filter((entry) => entry.node === name && entry.kind === "spend"));
  }
  spend("the whole tree", trace.filter((entry) => entry.kind === "spend"));
  const ledger = createPromotionLedger(() => new Date().toISOString(), {
    filePath: join(dir, "promotions.jsonl")
  });
  const decisions = ledger.list().map((entry) => entry.decision.decision);
  const count = (kind: string) => decisions.filter((decision) => decision === kind).length;
  const chain = ledger.verifyChain();
  const state = chain.valid ? "valid" : `broken at entry ${chain.brokenAtSeq}`;
  lines.push(`promotion ledger: ${decisions.length} decisions (${count("promote")} promote, ` +
    `${count("reject")} reject); hash chain ${state}`);
  return lines;
}

export async function main(dir: string) {
  const lines = report(dir);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
