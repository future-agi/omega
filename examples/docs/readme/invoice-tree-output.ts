// The command behind the README's invoice output block: runs the example against the scripted
// extractor its test uses and says what happened, node by node, in the order of the finished tree.
// Every rejection it prints is the text the retried agent was given (read from the model request),
// "at once" is how many extractor runs overlapped on the wire, and the token count is the ledger's.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { TaskNode } from "@omega/core";
import { MODELS } from "../_shared/models.ts";
import { lastUserText, type RecordedRequest, type Responder, withRoutedReplay } from "@omega/core/testing";
import { idsIn } from "./invoice-tree-data.ts";
import { carelessExtractor } from "./invoice-tree-replies.ts";
import { MAX_RUN_TOKENS, main as example } from "./invoice-tree.ts";

type Run = Awaited<ReturnType<typeof example>>;
const RETRY = "\nRejected: ";
const pad = (label: string) => label.padEnd(25);
const count = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The rejections each goal's retries were given, in order, read from what the model was shown. */
function rejectionsByGoal(requests: readonly RecordedRequest[]): Map<string, string[]> {
  const told = new Map<string, string[]>();
  for (const request of requests) {
    if (request.view.toolResults.length > 0) continue; // the first request of each attempt is enough
    const [goal = "", rejection] = lastUserText(request.view).split(RETRY);
    if (rejection !== undefined) told.set(goal, [...(told.get(goal) ?? []), rejection]);
  }
  return told;
}

/** The most extractor runs that were in flight at the same time: first request to last, per ask. */
function peakAtOnce(requests: readonly RecordedRequest[], goals: readonly string[]): number {
  const spans = new Map<string, [number, number]>();
  requests.forEach((request, index) => {
    const ask = lastUserText(request.view);
    if (!goals.includes(ask.split(RETRY)[0]!)) return;
    const span = spans.get(ask);
    spans.set(ask, span === undefined ? [index, index] : [span[0], index]);
  });
  const all = [...spans.values()];
  return Math.max(0, ...all.map(([start]) => all.filter(([s, end]) => s <= start && start <= end).length));
}

/** One node's attempts: the first result, then one line per retry. */
function attemptLines(label: string, node: TaskNode, split: boolean, told: readonly string[]): string[] {
  const failures = node.status === "verified" && !split ? node.attempts - 1 : node.attempts;
  const lines: string[] = [];
  for (let attempt = 1; attempt <= node.attempts; attempt += 1) {
    const failed = attempt <= failures;
    const evidence = failed && attempt === 1 && told[0] !== undefined ? `: ${told[0]}` : "";
    const verdict = failed ? `rejected${attempt === 1 ? "" : " again"}${evidence}` : `accepted${attempt === 1 && node.evidence ? `: ${node.evidence}` : ""}`;
    lines.push(attempt === 1 ? `${pad(label)}${verdict}` : `${pad("")}retried with that evidence: ${verdict}`);
  }
  return lines;
}

export function summary({ tree, spent }: Run, requests: readonly RecordedRequest[]): string[] {
  const told = rejectionsByGoal(requests);
  const { root } = tree;
  const parts = tree.nodes.filter((node) => node.parentId === root.id);
  const split = parts.length > 0;
  const lines = attemptLines("one agent, whole batch", root, split, told.get(root.goal) ?? []);
  if (split) {
    const atOnce = peakAtOnce(requests, parts.map((part) => part.goal));
    lines.push(`${pad(`split into ${parts.length} invoices`)}one agent each, ${atOnce} running at once`);
    for (const part of parts) {
      const partLines = attemptLines(`  ${idsIn(part.goal).join(", ")}`, part, false, told.get(part.goal) ?? []);
      // An accepted part says only that it was accepted; the whole batch shows the totals.
      lines.push(...partLines.map((line) => line.replace(/accepted: .*$/, "accepted")));
    }
    lines.push(`${pad("whole batch")}${root.status === "verified" ? `accepted: ${root.evidence}` : "not accepted: an invoice could not be verified"}`);
  }
  lines.push(`${pad("one budget")}${requests.length} model calls, ${count(spent.totalTokens)} of ${count(MAX_RUN_TOKENS)} tokens, across every agent`);
  return lines;
}

/** Runs the example against `responder` (the careless extractor by default) and returns the summary. */
export async function main(responder: Responder = carelessExtractor): Promise<string[]> {
  const { result, requests } = await withRoutedReplay(MODELS.openai, responder, () => example());
  return summary(result, requests);
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
