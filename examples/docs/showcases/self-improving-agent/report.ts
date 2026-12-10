// Turns a scenario's result into the lines the page shows. Every line about a run is read back from
// that run's trace and messages, so the report shows what the runtime recorded, not what the code
// meant to do. Plumbing: the page shows the output, not this file.
import type { RunOutput, TraceEvent } from "@omega/core";
import type { main as scenario } from "./scenario.ts";
import { HELD_OUT } from "./held-out.ts";

type Scenario = Awaited<ReturnType<typeof scenario>>;
type Week = Scenario["week1"];

const pad = (text: string, width: number) => text.padEnd(width);

function argsOf(result: RunOutput): Map<string, Record<string, unknown>> {
  const args = new Map<string, Record<string, unknown>>();
  for (const message of result.messages) {
    for (const call of message.toolCalls ?? []) args.set(call.id, call.arguments as never);
  }
  return args;
}

/** One question's story, in the order the trace recorded it. */
export function runLines(service: string, result: RunOutput, events: readonly TraceEvent[]) {
  const mine = events.filter((event) => event.traceId === result.traceId);
  const calls = mine.filter((event) => event.kind === "model.requested").length;
  const args = argsOf(result);
  const outputs = new Map(result.toolResults.map((r) => [r.id, r]));
  const lines = [`[${service}] ${calls} model call${calls === 1 ? "" : "s"}`];
  const say = (what: string, detail: string) => lines.push(`  ${pad(what, 18)} ${detail}`);
  for (const { kind, data } of mine) {
    if (kind === "tool.finished") {
      const call = String(data.callId);
      const output = outputs.get(call);
      if (data.name === "fetch_latency") {
        const window = args.get(call)?.window ?? /the (\w+) query/.exec(output?.error ?? "")?.[1];
        const samples = Array.isArray(output?.content) ? output.content.length : 0;
        say(`fetch_latency ${window}`, data.ok ? `${samples} samples` : `failed: ${output?.error}`);
      } else if (data.name === "forge_tool") {
        const approval = mine.find((e) => e.kind === "tool.approval.resolved")?.data;
        const adopted = mine.find((e) => e.kind === "tool_forge.adopted")?.data.tool;
        const forged = output?.content as { adopted?: boolean } | undefined;
        say("forge_tool", `approved by ${approval?.reviewerId}; ` +
          (forged?.adopted ? `tests passed, admitted, adopted ${adopted}` : "nothing adopted"));
      } else {
        say(String(data.name), JSON.stringify(output?.content ?? output?.error));
      }
    }
    if (kind === "context.fresh_start") {
      const review = mine.find((e) => e.kind === "context.reviewed" && e.data.action === "freshStart");
      const fok = Number(review?.data.fok).toFixed(3);
      say("context manager", `fresh start from a brief (confidence ${fok} < 0.3)`);
    }
    if (kind === "model.adversarial_verify.refuted") say("check", `refuted: ${String(data.refutation)}`);
    if (kind === "context.rot.detected") {
      say("rot detector", `${String(data.kind)} on ${String(data.toolName)}: stopped for review`);
    }
  }
  const verified = mine.some((event) => event.kind === "model.adversarial_verify.accepted");
  if (typeof result.content === "string" && result.content.length > 0) {
    say("answer", `${result.content}${verified ? " (check: verified)" : ""}`);
  }
  return lines;
}

export function weekLines(week: Week) {
  return [
    ...week.runs.flatMap(({ service, result }) => runLines(service, result, week.trace.events)),
    ...week.refused.map(({ service, refutation }) => `[${service}] refused by the check: ${refutation}`)
  ];
}

export function learnLines(learned: Scenario["learned"]) {
  const groups = learned.trend.traceLearningTrend?.groups ?? [];
  const classes = Object.entries(learned.signals.errorClasses).map(([k, n]) => `${k} ${n}`);
  const failures = Object.entries(learned.signals.toolFailures ?? {}).map(([k, n]) => `${k} ${n}`);
  const lines = [
    `trend: ${groups.map((g) => `${g.key} x${g.occurrences} ${g.severity}`).join("; ")}`,
    `learning items captured: ${learned.trend.items.length}, status ${learned.trend.items[0]?.status}`,
    `signals: tool failures ${failures.join(", ")}; error classes ${classes.join(", ")}`
  ];
  for (const { name, proposal } of learned.proposals) {
    lines.push(`proposal "${name}":`);
    for (const { detail } of proposal.changes) {
      if (detail.kind === "append_instruction") lines.push(`  append instruction: ${detail.sentence}`);
      if (detail.kind === "tighten_reliability") {
        lines.push(`  reliability: ${detail.tool} -> ${detail.disposition}`);
      }
    }
  }
  return lines;
}

export function gateLines(result: Scenario) {
  const cells = (values: string[]) => values.map((value) => pad(value, 10)).join("").trimEnd();
  const row = (label: string, held: Record<string, { passed: boolean }>) =>
    `${pad(label, 15)}${cells(HELD_OUT.map((task) => (held[task]?.passed ? "pass" : "fail")))}`;
  const lines = [`${pad("held-out", 15)}${cells(HELD_OUT)}`];
  lines.push(row("current spec", result.baseline));
  for (const gate of result.gated) {
    const { improved, regressed } = gate.applied.gate;
    const codes = gate.decision.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined;
    const why = codes?.reasonCodes?.length ? ` (${codes.reasonCodes.join(", ")})` : "";
    lines.push(row(gate.name, gate.candidate));
    lines.push(
      `${pad("", 15)}gate: ${gate.applied.decision}, ${improved.length} improved, ` +
        `${regressed.length} regressed; rules: ${gate.decision.decision}${why}`
    );
  }
  const chain = result.ledger.verifyChain();
  lines.push(`promotion ledger: ${result.ledger.size()} decisions, chain valid=${chain.valid}`);
  for (const entry of result.ledger.list()) {
    const { subject, decision } = entry.decision;
    lines.push(`  ${subject.kind} ${subject.id}: ${decision}`);
  }
  return lines;
}

export function week2Lines(result: Scenario) {
  const health = result.week2.health.get("p95_latency");
  const versions = result.week2.store.versionsOf("p95_latency").map((v) => v.version);
  return [
    ...weekLines(result.week2),
    `tool memory: p95_latency version ${versions.join(", ")}; ${health.calls} calls, ` +
      `${health.errorCalls} errors, ${health.emptyCalls} empty`,
    `rollback restores the week 1 spec exactly: ${
      JSON.stringify(result.restored) === JSON.stringify(result.original)
    }`
  ];
}

/** The two weeks side by side: what the analyst needed to answer the same four questions. */
export function compareLines(result: Scenario) {
  const count = (week: Week, kind: string, when = (_: TraceEvent) => true) =>
    week.trace.events.filter((event) => event.kind === kind && when(event)).length;
  const row = (label: string, week: Week) =>
    [
      pad(label, 8),
      pad(String(count(week, "model.requested")), 13),
      pad(String(count(week, "tool.finished", (e) => e.data.ok === false)), 14),
      pad(String(count(week, "model.adversarial_verify.refuted")), 17),
      pad(String(count(week, "tool.finished", (e) => e.data.name === "forge_tool")), 14),
      String(count(week, "model.adversarial_verify.accepted"))
    ].join("");
  return [
    `${pad("", 8)}${pad("model calls", 13)}${pad("failed calls", 14)}${pad("refuted answers", 17)}` +
      `${pad("tools forged", 14)}verified answers`,
    row("week 1", result.week1),
    row("week 2", result.week2)
  ];
}
