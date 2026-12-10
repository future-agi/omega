// What a run of the research society did, as lines to print: the rounds, the graph and the report,
// the promotion ledger, and the trace of one researcher. The live run prints every part; the page's
// output blocks print one part each (show.ts).
import type { PromotionDecision, TraceEvent } from "@omega/core";
import type { SocietyRun } from "./society.ts";

export const PARTS = ["society", "report", "ledger", "trace"] as const;
export type Part = (typeof PARTS)[number];

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Each run's agent, from its `run.started` event. */
function agentsByRun(events: readonly TraceEvent[]): Map<string, string> {
  const agentOf = new Map<string, string>();
  for (const event of events) {
    if (event.kind === "run.started") agentOf.set(event.runId, String(event.data?.agentId));
  }
  return agentOf;
}

/** The runs of one agent, in the order they started. */
function runsOf(events: readonly TraceEvent[], agent: string): string[] {
  const agentOf = agentsByRun(events);
  return [...new Set(events.map((event) => event.runId))].filter((id) => agentOf.get(id) === agent);
}

/** The tools one run called, in order, with approvals and refusals marked. */
function toolPath(events: readonly TraceEvent[], runId: string): string {
  const calls: string[] = [];
  const asked = new Set<string>();
  for (const event of events) {
    if (event.runId !== runId) continue;
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.kind === "tool.approval.resolved") {
      asked.add(String(data.callId));
      calls.push(`${String(data.toolName)} (${data.approved ? "approved" : "refused"})`);
    }
    if (event.kind === "tool.started" && !asked.has(String(data.callId))) calls.push(String(data.name));
  }
  const grouped: string[] = [];
  for (const call of calls) {
    const last = grouped.at(-1);
    const repeat = last !== undefined && (last === call || last.startsWith(`${call} x`));
    if (!repeat) grouped.push(call);
    else grouped[grouped.length - 1] = `${call} x${Number(last.split(" x")[1] ?? 1) + 1}`;
  }
  return grouped.join(" > ");
}

function societyLines(run: SocietyRun): string[] {
  const lines = [`question: ${run.question}`, `planner: ${run.facets.map((f) => f.id).join(", ")}`];
  const seen = new Map<string, number>();
  for (const round of run.rounds) {
    const who = round.members.length === 1 ? "1 researcher" : `${round.members.length} researchers in parallel`;
    lines.push(`round ${round.round}: ${who}: ${round.members.join(", ")}`);
    for (const member of round.members) {
      const agent = `researcher-${member}`;
      const nth = seen.get(agent) ?? 0;
      seen.set(agent, nth + 1);
      const runId = runsOf(run.trace.events, agent)[nth];
      lines.push(`  ${agent.padEnd(18)} ${runId === undefined ? "" : toolPath(run.trace.events, runId)}`);
    }
    if (round.sharedTools.length > 0) lines.push(`  shared tools: ${round.sharedTools.join(", ")}`);
    for (const claim of round.claims) {
      const why = claim.why === undefined ? "" : `  (${claim.why})`;
      lines.push(`  check  ${claim.decision.padEnd(7)} [${claim.facet}] ${claim.claim}${why}`);
    }
    for (const verdict of round.verdicts) {
      const reason = verdict.verdict === "challenge" ? `: ${verdict.reason}` : "";
      lines.push(`  review ${verdict.verdict.padEnd(9)} ${verdict.facet}${reason}`);
    }
  }
  const { accepted, rounds, peakMembers } = run.society;
  lines.push(`society: accepted=${accepted} after ${plural(rounds, "round")}, peak ${peakMembers} members`);
  return lines;
}

function reportLines(run: SocietyRun): string[] {
  const lines = ["graph:", ...run.graph.edges.map((edge) => `  ${edge}`)];
  lines.push("graph reach for \"What does the Harbour depot depend on?\":");
  for (const hit of run.reach) {
    const text = hit.text.length > 64 ? `${hit.text.slice(0, 61)}...` : hit.text;
    lines.push(`  ${hit.hops} hop${hit.hops === 1 ? "" : "s"} via "${hit.via}": ${text}`);
  }
  for (const [index, draft] of run.report.drafts.entries()) {
    const verdict = draft.problems.length === 0 ? "accepted" : "refused";
    lines.push(`report draft ${index + 1}: ${verdict}`);
    for (const problem of draft.problems) lines.push(`  ${problem}`);
  }
  lines.push("", ...run.report.text.split(/(?<=\.)\s+(?=[A-Z])/), "", "Sources:", ...run.report.sources);
  return lines;
}

/** One ledger line: what was decided, about what, and on which evidence. */
function decisionLine(decision: PromotionDecision, run: SocietyRun): string {
  const claims = run.rounds.flatMap((round) => round.claims);
  const receipt = decision.groundTruthReceipts[0];
  const checks = receipt?.checks ?? [];
  if (decision.subject.kind === "tool") {
    const probes = checks.filter((check) => check.id.startsWith("probe:"));
    const gained = probes.filter((check) => check.status === "passed").length;
    const by = decision.subject.processRef?.agentId ?? "";
    const evidence = `${gained} of ${probes.length} probes reached only with it`;
    return `  tool   ${decision.decision.padEnd(7)} ${decision.subject.id} (forged by ${by}): ${evidence}`;
  }
  const claim = claims.find((c) => c.eventId === decision.subject.id);
  const text = (claim?.claim ?? "").slice(0, 44);
  const status = receipt?.status ?? "no receipt";
  return `  claim  ${decision.decision.padEnd(7)} check ${status.padEnd(6)} [${claim?.facet}] ${text}...`;
}

function ledgerLines(run: SocietyRun): string[] {
  const chain = run.chainValid ? "hash chain valid" : "hash chain BROKEN";
  const head = `promotion ledger: ${plural(run.decisions.length, "decision")}, ${chain}`;
  return [head, ...run.decisions.map((decision) => decisionLine(decision, run))];
}

const LEFT_OUT = /^(model\.stream\.|run\.checkpointed$|agent\.contract\.evaluated$)/;

/** The events of the cost researcher's run: the forge, the admission, the new tool's first call. */
export function traceLines(run: SocietyRun, agent = "researcher-cost"): string[] {
  const runId = runsOf(run.trace.events, agent)[0];
  const lines: string[] = [];
  for (const event of run.trace.events) {
    if (event.runId !== runId || LEFT_OUT.test(event.kind)) continue;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const detail: Record<string, () => string> = {
      "model.requested": () => `turn ${String(data.turn)}, ${plural(Number(data.toolCount), "tool")} offered`,
      "model.responded": () => (data.hasToolCalls ? "tool calls" : "an answer"),
      "tool.started": () => String(data.name),
      "tool.finished": () => `${String(data.name)} ${data.ok ? "ok" : "failed"}`,
      "tool.approval.requested": () => `${String(data.toolName)}, risk ${String(data.risk)}`,
      "tool.approval.resolved": () =>
        `${data.approved ? "approved" : "refused"} by ${String(data.reviewerId)}`,
      "tool_forge.adopted": () => `${String(data.tool)}, offered from the next turn`,
      "run.started": () => agent,
      "run.finished": () => plural(Number(data.toolResults), "tool result")
    };
    lines.push(`${event.kind.padEnd(24)} ${detail[event.kind]?.() ?? ""}`.trimEnd());
  }
  return lines;
}

/** The lines of each part asked for, in order. */
export function describeRun(run: SocietyRun, parts: readonly Part[] = PARTS): string[] {
  const of: Record<Part, (run: SocietyRun) => string[]> = {
    society: societyLines,
    report: reportLines,
    ledger: ledgerLines,
    trace: (r) => traceLines(r)
  };
  return parts.flatMap((part, index) => [...(index > 0 ? [""] : []), ...of[part](run)]);
}
