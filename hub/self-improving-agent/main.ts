// A latency-question demo using fetch_latency and p95. Fixed rules map tool-error counts to candidate instructions;
// a brevity-only candidate is also tested. The gate requires more held-out answers containing the expected p95
// number, with no previously matching answer lost. Decisions go to a temporary JSONL ledger; week 2 reads the
// current in-memory instructions. Each demo() starts from BASE_INSTRUCTIONS and a new ledger, not earlier decisions.
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, tool, type RunOutput } from "@omega/core";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";

// 1. The world: latency samples per service. A one-hour window times out; five minutes works.
const SAMPLES: Record<string, number[]> = {
  checkout: [110, 120, 125, 130, 140, 150, 160, 170, 180, 190, 200, 210, 230, 260, 300, 340, 420, 520, 700, 980],
  search: [20, 22, 25, 25, 28, 30, 31, 33, 35, 38, 40, 44, 47, 52, 60, 75, 90, 120, 180, 410],
  login: [60, 61, 64, 66, 70, 72, 75, 80, 84, 90, 96, 105, 115, 130, 150, 190, 250, 330, 480, 900],
  upload: [300, 320, 340, 360, 380, 400, 420, 450, 480, 520, 560, 620, 700, 800, 950, 1200, 1500, 2100, 3000, 5200]
};
export const percentile95 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

const fetchLatency = tool({
  name: "fetch_latency",
  description: "Latency samples in ms for one service over a window: 5m or 1h.",
  inputSchema: { service: "string", window: "string" },
  annotations: { readOnly: true },
  execute: ({ service, window }: { service: string; window: string }) => {
    if (window !== "5m") throw new Error(`The metrics API timed out on window ${window}.`);
    return { service, samples: SAMPLES[service] ?? [] };
  }
});
/** The samples a p95 call was given, or why they are not samples: anything but comma-separated numbers is refused. */
function parseSamples(samples: string): number[] {
  const values = String(samples).replace(/^\s*\[|\]\s*$/g, "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "").map(Number);
  if (values.length === 0 || values.some((value) => !Number.isFinite(value))) {
    // A real model may call p95 before fetch_latency ("[]", "latency_samples"): fail loudly so it can recover,
    // instead of answering {"p95": null} as if that were a measurement.
    throw new Error(`p95 needs the samples fetch_latency returned, as comma-separated numbers; got ${JSON.stringify(String(samples).slice(0, 40))}.`);
  }
  return values;
}

export const p95 = tool({
  name: "p95",
  description: "The 95th percentile of a list of samples, as a number. Pass the samples fetch_latency returned, comma-separated.",
  inputSchema: { service: "string", samples: "string" },
  annotations: { readOnly: true },
  execute: ({ samples }: { service: string; samples: string }) => ({ p95: percentile95(parseSamples(samples)) })
});

export interface Question { readonly service: string; readonly text: string }
export const WEEK_ONE: Question[] = [{ service: "checkout", text: "What was p95 latency for checkout?" }, { service: "search", text: "What was p95 latency for search?" }, { service: "login", text: "What was p95 latency for login?" }];
export const HELD_OUT: Question[] = [{ service: "upload", text: "What was p95 latency for upload?" }, { service: "login", text: "What was p95 latency for login?" }, { service: "checkout", text: "What was p95 latency for checkout?" }];

export const BASE_INSTRUCTIONS = "You are an on-call latency analyst. Answer with one sentence that states the p95 in ms.";
export const RULES = {
  window: "Call fetch_latency with window 5m; the 1h window times out.",
  measure: "Compute every percentile with the p95 tool; never read it off the samples.",
  fetchFirst: "Call fetch_latency first, then pass the samples it returns, comma-separated, to the p95 tool."
};

// 2. The scripted analyst: it follows the rules that are in its instructions, and makes the mistakes of an
//    analyst that lacks them: a 1h window (timeout) and a percentile read off the samples.
function createModel() {
  const respond = (request: { messages: { role: string; content: unknown }[] }) => {
    const system = request.messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
    const ask = String(request.messages.find((m) => m.role === "user")?.content ?? "");
    const service = Object.keys(SAMPLES).find((name) => ask.includes(name)) ?? "checkout";
    const outputs = toolOutputs<{ samples?: number[]; p95?: number; ok?: boolean; error?: string }>(request as never);
    const last = outputs.at(-1);
    if (outputs.length === 0) return { content: "", toolCalls: [{ id: "c1", name: "fetch_latency", arguments: { service, window: system.includes(RULES.window) ? "5m" : "1h" } }] };
    if (last?.output.ok === false || typeof last?.output.error === "string") return { content: "I could not read the metrics, so I cannot give a p95." };
    if (last?.output.samples) {
      const samples = last.output.samples;
      if (system.includes(RULES.measure)) return { content: "", toolCalls: [{ id: "c2", name: "p95", arguments: { service, samples: samples.join(",") } }] };
      return { content: `The p95 for ${service} was about ${samples[Math.floor(samples.length / 2)]} ms.` };
    }
    return { content: `The p95 for ${service} was ${last?.output.p95} ms.` };
  };
  return liveOrScripted({ maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? RUN_MAX_CALLS), scripted: { id: "scripted-analyst", turns: Array.from({ length: 200 }, () => respond) } });
}

/** A run asks 18 questions (week 1, two held-out runs per candidate, week 2) of at most 6 turns each. */
export const RUN_MAX_CALLS = 18 * 6;
let currentModel: ReturnType<typeof createModel> | undefined;
/** The run's one model: every question shares it, so OMEGA_HUB_MAX_CALLS caps the whole run, not each question. */
export function runModel(): ReturnType<typeof createModel> {
  return (currentModel ??= createModel());
}

export interface Graded { readonly question: Question; readonly answer: string; readonly correct: boolean; readonly errors: string[] }

/** Ask one question with the given instructions and grade the answer against the true p95. */
export async function ask(instructions: string, question: Question): Promise<Graded> {
  const model = runModel();
  const result: RunOutput = await runAgent({ name: "Latency analyst", instructions, model: model.id, tools: [fetchLatency, p95] }, question.text, { providers: [model], maxTurns: 6 });
  const answer = String(result.content);
  const truth = percentile95(SAMPLES[question.service]!);
  return { question, answer, correct: new RegExp(`\\b${truth}\\b`).test(answer), errors: classifyErrors(result.toolResults) };
}

/** The mistake classes one run's tool results show: a timed-out fetch, no p95 at all, or p95 only on bad samples. */
export function classifyErrors(toolResults: readonly { readonly name: string; readonly ok: boolean; readonly error?: unknown }[]): string[] {
  if (toolResults.some((entry) => !entry.ok && /timed out/.test(String(entry.error)))) return ["metrics-timeout"];
  const measured = toolResults.filter((entry) => entry.name === "p95");
  if (measured.length === 0) return ["unmeasured-percentile"];
  if (!measured.some((entry) => entry.ok)) return ["bad-samples"];
  return [];
}

export async function runWeek(instructions: string, questions: Question[] = WEEK_ONE): Promise<Graded[]> {
  const out: Graded[] = [];
  for (const question of questions) out.push(await ask(instructions, question));
  return out;
}

/** 3. Learning: count the error classes of the week and write one rule per class seen at least twice. */
export function propose(week: Graded[]): { name: string; instructions: string }[] {
  const counts: Record<string, number> = {};
  for (const graded of week) for (const error of graded.errors) counts[error] = (counts[error] ?? 0) + 1;
  const learned = [
    counts["metrics-timeout"]! >= 2 ? RULES.window : "",
    counts["unmeasured-percentile"]! >= 1 || counts["metrics-timeout"]! >= 2 ? RULES.measure : "",
    counts["bad-samples"]! >= 1 ? RULES.fetchFirst : ""
  ].filter(Boolean);
  return [
    { name: "learned rules", instructions: [BASE_INSTRUCTIONS, ...learned].join(" ") },
    { name: "be brief", instructions: "You are an on-call latency analyst. Answer in as few words as you can." }
  ];
}

/** 4. The gate: promote only if the candidate answers more held-out questions and breaks none that passed. */
export async function gate(current: string, candidate: { name: string; instructions: string }, ledger: string) {
  const before = await runWeek(current, HELD_OUT);
  const after = await runWeek(candidate.instructions, HELD_OUT);
  const wins = after.filter((entry) => entry.correct).length - before.filter((entry) => entry.correct).length;
  const regressions = before.filter((entry, index) => entry.correct && !after[index]!.correct).length;
  const promoted = wins > 0 && regressions === 0;
  appendFileSync(ledger, `${JSON.stringify({ candidate: candidate.name, before: before.filter((e) => e.correct).length, after: after.filter((e) => e.correct).length, regressions, promoted })}\n`);
  return { name: candidate.name, before: before.filter((e) => e.correct).length, after: after.filter((e) => e.correct).length, regressions, promoted };
}

export async function demo() {
  currentModel = undefined; // a fresh call budget for each run
  const ledger = join(mkdtempSync(join(tmpdir(), "self-improving-")), "ledger.jsonl");
  const lines: string[] = [];
  const week = await runWeek(BASE_INSTRUCTIONS);
  for (const graded of week) lines.push(`week 1: ${graded.question.service.padEnd(8)} ${graded.correct ? "right" : "wrong"}  ${graded.errors.join(",") || "ok"}`);
  lines.push(`week 1 score: ${week.filter((entry) => entry.correct).length} of ${week.length}`);
  let current = BASE_INSTRUCTIONS;
  const decisions = [];
  for (const candidate of propose(week)) {
    const decision = await gate(current, candidate, ledger);
    decisions.push(decision);
    lines.push(`candidate "${decision.name}": held-out ${decision.before} -> ${decision.after}, regressions ${decision.regressions}: ${decision.promoted ? "PROMOTED" : "refused"}`);
    if (decision.promoted) current = candidate.instructions;
  }
  const week2 = await runWeek(current);
  lines.push(`week 2 score with the promoted spec: ${week2.filter((entry) => entry.correct).length} of ${week2.length}`);
  return { lines, decisions, week, week2, current };
}

if (process.argv[1] === import.meta.filename) for (const line of (await demo()).lines) console.log(line);
