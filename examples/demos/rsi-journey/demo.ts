// The Omega self-improvement journey: one support agent, five steps, from a first build to a living
// agent that keeps improving behind gates, and an exact rollback. Each step opens with a caption and
// ends with one plain result line; an end card sums it up. No product code is added: every step wires
// shipped `@omega/core` functions or the shipped `omega` CLI together (see README.md).
//
//   --live      a real model through the local recording relay (relay.ts); the route comes from the
//               environment (names only): OMEGA_MODEL_BASE_URL + OMEGA_MODEL [+ OMEGA_MODEL_API_KEY],
//               or ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY | ANTHROPIC_AUTH_TOKEN. --provider=, --model=.
//               When every step passes, the replies are saved to fixtures/live-run.json.
//   --replay    the same journey, the captured replies served by the relay. No key, no network.
//   --fixture=<path>   read or write the captured replies at another path.
//   --check-route      with --live: print the route the run would use and exit; no model call.
//   --pace=<ms>        hold each printed line for <ms> (record.sh uses it); captions hold 1.5x. With a pace,
//                      each step's RESULT and next: lines are held together for RESULT_HOLD_MS, and on a
//                      terminal a model wait of over PROGRESS_AFTER_MS prints a progress line (terminal only:
//                      never in the lines, the tests or the fixture).
//   --until=<n>        run steps 1..n only (development; never saves a fixture).
//   --from=<n>         start at step n from a hand-made state (dev-seed.ts; development only, never saves a fixture).
//
// Serve mode (opt-in, serve-mode.ts): OMEGA_JOURNEY_SERVE=1 with OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE (an
// `omega serve` of the project serve-project.ts writes) creates the agent runs there with `omega runs create`, and
// pushes each version's instructions there as prompt versions (serve-prompts.ts). Without it, nothing changes.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_MODEL_CALLS, ModelRelay, liveRoute, type Mode, type RouteChoice, type Work } from "./relay.ts";
import { FIT, HELD_OUT, baselineSpec } from "./agent.ts";
import { HELD_OUT_5 } from "./step5-cases.ts";
import { seedState } from "./dev-seed.ts";
import type { JourneyState, StepContext, StepReport } from "./journey.ts";
import { run as step1 } from "./step1-build.ts";
import { run as step2 } from "./step2-learn.ts";
import { run as step3 } from "./step3-optimize.ts";
import { run as step4 } from "./step4-forge.ts";
import { run as step5 } from "./step5-living.ts";
import { ServeSession, serveConfig, serveLine, setServeSession, type ServeConfig, type ServedRun } from "./serve-mode.ts";
import { pushPromptVersions } from "./serve-prompts.ts";
import { scrubPaths, shown } from "./paths.ts";

export const FIXTURE = fileURLToPath(new URL("./fixtures/live-run.json", import.meta.url));

/** A gate that promotes a version (the word its step used is "promoted"). */
const promotes = (gate: string) => /held-out gate|promotion gate/.test(gate);
type StepOutcome = "PASSED" | "FAILED" | "RAN";
/** PASSED, FAILED, or RAN: the step's checks passed but every promotion gate it ran refused, so nothing changed. */
function stepOutcome(report: StepReport, step: number, gates: JourneyState["gates"]): StepOutcome {
  if (!report.ok) return "FAILED";
  const own = gates.filter((g) => g.step === step && promotes(g.gate));
  return own.length > 0 && own.every((g) => g.decision !== "passed") ? "RAN" : "PASSED";
}
/** One short reason for a failed step: the first clause of its result line. */
const failureReason = (report: StepReport) => report.result.split(";")[0]!.trim().slice(0, 120);
/** With a pace: how long a step's RESULT line and its next: line stay on screen together, before the next step. */
export const RESULT_HOLD_MS = 8_000;
/**
 * With a pace: a silence this long while a model request is open, or while a step waits on counted work
 * (relay.work: answers scored, CLI commands done), emits a still-working progress line. On a TTY it updates
 * one ephemeral line in place and erases it before the next real line; outside a TTY it prints at most one
 * line per PROGRESS_NON_TTY_EVERY_MS (15 s). Never emits two consecutive lines identical apart from seconds.
 */
export const PROGRESS_AFTER_MS = 5_000;
export const PROGRESS_EVERY_MS = 20_000;
export const PROGRESS_NON_TTY_EVERY_MS = 15_000;

/** A model call the relay is sending again: why the last attempt dropped, and which attempt is under way. */
export interface Retrying {
  readonly reason: string;
  readonly attempt: number;
  readonly of: number;
}

/**
 * What a progress line says, without the seconds waited: a new line prints only when this changes (the counter
 * moved, or a retry started or ended).
 */
export function progressKey(calls: number, work?: Pick<Work, "what" | "unit" | "total" | "done">, retrying?: Retrying): string {
  const counter = work === undefined ? `calls ${calls}` : `${work.what}|${work.done()}|${work.total ?? ""}|${work.unit}`;
  return retrying === undefined ? counter : `${counter}|retry ${retrying.reason} ${retrying.attempt}/${retrying.of}`;
}

/** A still-working line with its elapsed-seconds count normalized away, so identical waits compare equal. */
export const progressSignature = (line: string): string =>
  line.replace(/^\r\x1b\[2K/, "").replace(/, \d+ s\b/, ", <N> s").trimEnd();

/** Plain description of what is running when a step has no counted work set (e.g. step 4's tool forge). */
function fallbackWhat(step: number, runKey: string): string {
  if (runKey === "s4-forge-writer") return "forging refund_deadline tool (writing code and tests)";
  if (runKey.startsWith("s4-forge-agent/")) return `forging refund_deadline tool (case ${runKey.split("/").pop()})`;
  if (runKey === "") return `waiting on step ${step} work`;
  return runKey.includes("/") ? `running case ${runKey.split("/").pop()}` : `running ${runKey}`;
}

/**
 * The progress line of a long model wait, from the relay's latest run key (e.g. "s5-heldout-1a2b3c4d/change-email").
 * It is printed while a model request is open (relay.inFlight > 0) or a step waits on counted work (relay.work).
 * When the relay is sending a model call again, the line says so: "retrying (relay 502), attempt 2 of 4".
 * When `step` is provided, the line leads with `step <n>:` and always names what is running and how far along it is.
 */
export function progressLine(
  runKey: string,
  calls: number,
  waitedMs: number,
  work?: Pick<Work, "what" | "unit" | "total" | "done" | "callsAtStart">,
  retrying?: Retrying,
  step?: number
): string {
  const modelCalls = `${calls} model call${calls === 1 ? "" : "s"} so far`;
  const secs = Math.round(waitedMs / 1000);
  // A fetch failure code can be long (up to 41 characters): the line keeps its first 16, so it fits WIDTH.
  const retry = retrying === undefined ? "" : `; retrying (relay ${retrying.reason.slice(0, 16)}), attempt ${retrying.attempt} of ${retrying.of}`;
  if (step !== undefined) {
    const prefix = `  ... step ${step}:`;
    if (work !== undefined) {
      const fresh = work.callsAtStart === undefined || calls > work.callsAtStart;
      const latest = fresh && retrying === undefined && runKey.includes("/") ? ` (last case ${runKey.split("/").pop()})` : "";
      const counter = work.total === undefined ? `${work.done()}` : `${Math.min(work.done(), work.total)} of ${work.total}`;
      const fits = [
        `${prefix} ${work.what}, ${counter} ${work.unit}${latest}${retry}, ${secs} s`,
        `${prefix} ${work.what}, ${counter} ${work.unit}${retry}, ${secs} s`,
        `${prefix} ${counter} ${work.unit}${retry}, ${secs} s`
      ];
      return fits.find((line) => line.length <= WIDTH) ?? `${prefix} ${counter} ${work.unit.slice(0, 24)}${retry}, ${secs} s`.slice(0, WIDTH);
    }
    const what = fallbackWhat(step, runKey);
    const fits = [`${prefix} ${what} (${modelCalls})${retry}, ${secs} s`, `${prefix} ${what}${retry}, ${secs} s`];
    return fits.find((line) => line.length <= WIDTH) ?? `${prefix} ${modelCalls}${retry}, ${secs} s`;
  }
  const waited = `  ... still working, ${secs} s`;
  if (work !== undefined) {
    // The step's own counter (n of N answers scored), then the case of the latest model call when it names one.
    const fresh = work.callsAtStart === undefined || calls > work.callsAtStart;
    const latest = fresh && retrying === undefined && runKey.includes("/") ? ` (last case ${runKey.split("/").pop()})` : "";
    const counter = work.total === undefined ? `${work.done()}` : `${Math.min(work.done(), work.total)} of ${work.total}`;
    // The line fits WIDTH: on a long one the latest case goes first, then the work's name; the counter and a retry stay.
    const fits = [`${waited}: ${work.what}, ${counter} ${work.unit}${latest}${retry}`, `${waited}: ${work.what}, ${counter} ${work.unit}${retry}`];
    return fits.find((line) => line.length <= WIDTH) ?? `${waited}: ${counter} ${work.unit}${retry}`;
  }
  const latest = runKey === "" ? "no model call yet" : `last model call: ${runKey.includes("/") ? `case ${runKey.split("/").pop()}` : runKey}`;
  if (retrying === undefined) return `${waited} (${latest}; ${modelCalls})`;
  return `${waited} (${latest})${retry}`.length <= WIDTH ? `${waited} (${latest})${retry}` : `${waited}${retry}`;
}

export interface ProgressSnapshot {
  readonly step?: number;
  readonly runKey: string;
  readonly calls: number;
  readonly work?: Pick<Work, "what" | "unit" | "total" | "done" | "callsAtStart">;
  readonly retrying?: Retrying;
  readonly inFlight: number;
  readonly pausing: boolean;
}

export interface ProgressOptions {
  readonly isTTY?: boolean;
  readonly write?: (chunk: string) => void;
  readonly afterMs?: number;
  readonly nonTtyEveryMs?: number;
  readonly intervalMs?: number;
}

export interface ProgressReporter {
  onSayStart(): void;
  onSayEnd(now: number): void;
  tick(now: number, snap: ProgressSnapshot): boolean;
}

/**
 * Formats and throttles still-working notices for long waits:
 * - Never emits two consecutive lines identical apart from the elapsed seconds.
 * - On a TTY, updates one ephemeral line in place and erases it before the next say() (0 permanent rows).
 * - Outside a TTY, prints at most one line per `nonTtyEveryMs` (default 15 s).
 */
export function createProgressReporter(options: {
  readonly isTTY: boolean;
  readonly write: (chunk: string) => void;
  readonly afterMs?: number;
  readonly nonTtyEveryMs?: number;
}): ProgressReporter {
  const afterMs = options.afterMs ?? PROGRESS_AFTER_MS;
  const nonTtyEveryMs = options.nonTtyEveryMs ?? PROGRESS_NON_TTY_EVERY_MS;
  let lastPrintAt = Date.now();
  let lastEmitAt = 0;
  let lastSig = "";
  let showingInPlace = false;
  return {
    onSayStart() {
      if (showingInPlace) {
        options.write("\r\x1b[2K");
        showingInPlace = false;
      }
    },
    onSayEnd(now: number) {
      lastPrintAt = now;
      lastEmitAt = 0;
    },
    tick(now: number, snap: ProgressSnapshot): boolean {
      const silent = now - lastPrintAt;
      if (snap.pausing || (snap.inFlight === 0 && snap.work === undefined) || silent < afterMs) return false;
      const line = progressLine(snap.runKey, snap.calls, silent, snap.work, snap.retrying, snap.step);
      const sig = progressSignature(line);
      if (sig === lastSig) return false;
      if (!options.isTTY && lastEmitAt > lastPrintAt && now - lastEmitAt < nonTtyEveryMs) return false;
      lastEmitAt = now;
      lastSig = sig;
      if (options.isTTY) {
        options.write(`\r\x1b[2K${line}`);
        showingInPlace = true;
      } else {
        options.write(`${line}\n`);
      }
      return true;
    }
  };
}

export const STEPS = [
  { caption: "STEP 1 of 5: Build a support agent and measure it", run: step1 },
  { caption: "STEP 2 of 5: A failing tool gets a fallback the proposer picks from the registered tools", run: step2 },
  { caption: "STEP 3 of 5: omega optimize --generate writes new instructions; the gate decides", run: step3 },
  { caption: "STEP 4 of 5: The agent forges a tool it is missing", run: step4 },
  { caption: "STEP 5 of 5: Keep improving in production", run: step5 }
] as const;

/** The limits on the end card, one per line. */
export const LIMITS = [
  "LIMITS:",
  "- in real use a person approves each promotion; here the script approves",
  "- replay serves one captured live run; a new live run can give other answers and scores",
  "- the case sets are small and made up; this is not a benchmark",
  "- step 3's omega optimize scores the instructions alone: the omega CLI cannot load this demo's lookup tools",
  "- step 3's proposer learns only from the fit cases' judge feedback, so it cannot learn a policy rule only a held-out case asks about",
  `- step 3 selects on few cases: ${FIT.length} fit cases, ${FIT.filter((c) => c.kind === "policy").length} of them policy cases`
] as const;

/** What a newcomer can run next: the commands of README.md, run from the repository root. */
export const NEXT_STEPS = [
  "TRY IT YOURSELF (from the repository root, see examples/demos/rsi-journey/README.md):",
  "- first, once: pnpm install && pnpm --filter \"@omega/cli...\" build",
  "- no key needed: pnpm test:demo-rsi-journey",
  "- replay the captured run: node --import tsx examples/demos/rsi-journey/demo.ts --replay"
] as const;

/** Printed lines are wrapped at a word boundary to this width (the recording is 140 columns wide). */
export const WIDTH = 110;
/** A rule line that separates the steps on screen. */
export const RULE = "-".repeat(WIDTH);

/**
 * One line, wrapped at spaces to `width`: a word is never broken (a single word longer than `width` stays
 * whole on its own line). Continuation lines keep the line's indent plus 4 spaces.
 */
export function wrap(line: string, width = WIDTH): string[] {
  if (line.length <= width) return [line];
  const indent = /^ */.exec(line)![0];
  const words = line.slice(indent.length).split(" ");
  const out: string[] = [];
  let current = indent + words.shift()!;
  for (const word of words) {
    if (`${current} ${word}`.length <= width) current += ` ${word}`;
    else {
      out.push(current.trimEnd());
      current = `${indent}    ${word}`;
    }
  }
  out.push(current);
  return out;
}

export interface DemoResult {
  /** The lines as printed: wrapped to WIDTH. */
  readonly lines: string[];
  /** The same lines before wrapping, one per say() (what the tests match on). */
  readonly said: string[];
  readonly reports: StepReport[];
  readonly state: JourneyState;
  readonly modelCalls: number;
  readonly drops: number;
  readonly ok: boolean;
  /** Serve mode: the runs created on the server, in order. */
  readonly served?: readonly ServedRun[];
}

export interface DemoOptions {
  readonly fixturePath?: string;
  readonly live?: RouteChoice;
  readonly paceMs?: number;
  readonly until?: number;
  /** Development only: start at this step from dev-seed.ts's hand-made state. */
  readonly from?: number;
  readonly print?: (line: string) => void;
  /** Progress-line reporting overrides (tests pass this to capture still-working lines). */
  readonly progress?: ProgressOptions;
  /** Serve mode (serve-mode.ts): the agent runs are created on this omega serve. The command line reads it from OMEGA_JOURNEY_SERVE. */
  readonly serve?: ServeConfig;
}

export async function runDemo(mode: Mode, options: DemoOptions = {}): Promise<DemoResult> {
  const fixturePath = options.fixturePath ?? FIXTURE;
  const print = options.print ?? ((line: string) => process.stdout.write(`${line}\n`));
  const until = Math.min(options.until ?? STEPS.length, STEPS.length);
  const lines: string[] = [];
  const said: string[] = [];
  const pace = (ms: number) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());
  const paced = (options.paceMs ?? 0) > 0;
  /** True while the run itself pauses (a pace or a hold): no progress line then. */
  let pausing = false;
  /** The step currently running (1..5), and whether it has printed its opening plain sentence yet. */
  let currentStep: number | undefined;
  let stepSpoke = false;
  // During a long wait, report what is running and how far along it is (terminal/progress stream only:
  // never in the run's lines, the replay comparison or the fixture).
  const reporter = options.progress !== undefined || (paced && options.print === undefined)
    ? createProgressReporter({
      isTTY: options.progress?.isTTY ?? Boolean(process.stdout.isTTY),
      write: options.progress?.write ?? ((chunk: string) => process.stdout.write(chunk)),
      afterMs: options.progress?.afterMs ?? PROGRESS_AFTER_MS,
      nonTtyEveryMs: options.progress?.nonTtyEveryMs ?? PROGRESS_NON_TTY_EVERY_MS
    })
    : undefined;
  const say = async (line: string, hold = 1) => {
    reporter?.onSayStart();
    said.push(line);
    for (const part of wrap(line)) {
      lines.push(part);
      print(part);
    }
    pausing = true;
    await pace(Math.round((options.paceMs ?? 0) * hold));
    pausing = false;
    reporter?.onSayEnd(Date.now());
  };
  /** Hold the screen (a step's RESULT and next: lines) for RESULT_HOLD_MS when paced. */
  const holdResult = async () => {
    if (!paced) return;
    pausing = true;
    await pace(RESULT_HOLD_MS);
    pausing = false;
    reporter?.onSayEnd(Date.now());
  };
  // On a terminal (the recording), each step and the end card start on a cleared screen, so the step's
  // header stays at the top. The clear is not a line: tests and the fixture never see it.
  const clear = () => {
    reporter?.onSayStart();
    if (options.print === undefined && process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
  };
  const relay = new ModelRelay(mode, fixturePath, options.live);
  await relay.start();
  const serve = options.serve === undefined ? undefined : new ServeSession(options.serve, relay);
  if (serve !== undefined) {
    await serve.start();
    setServeSession(serve);
  }
  const progress = reporter !== undefined
    ? setInterval(() => {
      if (!stepSpoke) return;
      const retrying = [...relay.retrying.values()].at(-1);
      reporter.tick(Date.now(), {
        ...(currentStep !== undefined ? { step: currentStep } : {}),
        runKey: relay.lastRunKey,
        calls: relay.calls,
        ...(relay.work !== undefined ? { work: relay.work } : {}),
        ...(retrying !== undefined ? { retrying } : {}),
        inFlight: relay.inFlight,
        pausing
      });
    }, options.progress?.intervalMs ?? 500)
    : undefined;
  const home = mkdtempSync(join(tmpdir(), "omega-rsi-journey-home-"));
  const reports: StepReport[] = [];
  /** The agent's instructions and tools after each step (serve mode pushes them as prompt versions). */
  const versions: { readonly step: number; readonly instructions: string; readonly tools: readonly string[] }[] = [];
  const from = Math.max(1, options.from ?? 1);
  const state: JourneyState = from > 1 ? seedState(from, relay.modelId) : { spec: baselineSpec(relay.modelId), extraTools: [], heldOut: {}, scores: [], gates: [] };
  try {
    await say(`Omega self-improvement journey: one support agent for Brightdesk (a made-up company), five steps`, 1.5);
    await say(`model: ${relay.choice.model} via ${relay.choice.wire}`);
    await say(`mode: ${mode === "live" ? "live" : "replay of one captured live run"}`);
    if (serve !== undefined) {
      await say(serveLine(serve.config.server));
      await say("serve mode: every agent run of the measurements and of step 5 is created with omega runs create; step 4's forging run " +
        "stays in this process (it needs the forge and the review gate here), and steps 2 and 3 run omega CLI commands as before");
    }
    let step4Failure: string | undefined;
    for (const [index, step] of STEPS.entries()) {
      if (index >= until) break;
      if (index + 1 < from) continue;
      if (index + 1 > from) clear();
      await say("");
      await say(RULE);
      await say(step.caption, 1.5);
      await say(RULE);
      const dir = mkdtempSync(join(tmpdir(), `omega-rsi-journey-${index + 1}-`));
      // A long step starts a second screen with its header printed again, so the RESULT frame fits 30 rows.
      const continued = async (context: string) => {
        if (paced) {
          pausing = true;
          await pace(Math.min(RESULT_HOLD_MS, 4_000));
          pausing = false;
        }
        clear();
        await say("");
        await say(RULE);
        await say(`${step.caption} (continued): ${context}`, 1.5);
        await say(RULE);
      };
      currentStep = index + 1;
      stepSpoke = false;
      const stepSay = async (line: string) => {
        await say(`  ${line}`);
        stepSpoke = true;
      };
      const ctx: StepContext = { mode, relay, say: stepSay, continued, dir, home, state };
      if (index + 1 === 5 && step4Failure !== undefined) await stepSay(`step 4 failed (${step4Failure}); step 5 runs on the agent as it stands`);
      let report: StepReport;
      try {
        report = await step.run(ctx);
      } catch (error) {
        // W1c: an error message (product code, Node's fs errors) can embed an absolute path; the screen names it relative.
        const message = scrubPaths(error instanceof Error ? error.message : String(error));
        report = { ok: false, result: `step ${index + 1} stopped: ${message.split("\n")[0]!.slice(0, 300)}`, checks: { completed: false }, data: {} };
      } finally {
        currentStep = undefined;
        stepSpoke = false;
        rmSync(dir, { recursive: true, force: true });
      }
      reports.push(report);
      versions.push({ step: index + 1, instructions: state.spec.instructions, tools: [...(state.spec.tools ?? [])] });
      // The RESULT line and the next: line are printed together, then held on screen (H6: next: is not lost to the clear).
      const outcome = stepOutcome(report, index + 1, state.gates);
      await say(`RESULT of step ${index + 1}: ${report.result}${outcome === "FAILED" ? "  [FAILED]" : outcome === "RAN" ? "  [RAN: the gate kept the current instructions]" : ""}`, 0);
      if (report.ok && report.next !== undefined) await say(`next: ${report.next}`, 0);
      await holdResult();
      for (const error of relay.errors.splice(0)) await say(`  model route: ${error}`);
      if (!report.ok) {
        // A failed step marks the run failed. Step 5 still runs after a failed step 4: it needs the spec and history of
        // steps 1-3, not step 4's tool. Any other failed step ends the journey (the next step's inputs are missing).
        if (index + 1 === 4 && until >= 5) { step4Failure = failureReason(report); continue; }
        break;
      }
    }
    if (mode === "replay") {
      const unused = relay.unused();
      if (unused.length > 0) {
        reports.push({ ok: false, result: "replay differs from the live run", checks: { replayComplete: false }, data: { unused } });
        await say(`replay: ${unused.reduce((n, u) => n + u.count, 0)} recorded calls unused (${unused.slice(0, 3).map((u) => `${u.runKey} x${u.count}`).join(", ")}); the run differs from the live run  [FAILED]`);
      }
    }
    const ok = reports.length === until - from + 1 && reports.every((r) => r.ok);
    // Three outcomes per step: PASSED, FAILED, or RAN (its checks passed but every promotion gate of the step refused,
    // so nothing changed: step 3 with its gate refusing). "steps passed" counts PASSED only.
    const outcomes = reports.slice(0, Math.max(0, until - from + 1)).map((r, i) => ({ step: from + i, outcome: stepOutcome(r, from + i, state.gates) }));
    const stepsWith = (o: StepOutcome) => outcomes.filter((x) => x.outcome === o).map((x) => x.step);
    if (until === STEPS.length && from === 1) {
      const first = state.scores[0];
      const last = state.scores.at(-1);
      clear();
      await say("");
      await say(RULE);
      await say("END OF THE JOURNEY", 2);
      await say(RULE);
      await say(`step-1 support questions (held-out cases passed): ${first?.score ?? "?"} at step ${first?.step ?? "?"} -> ${last?.score ?? "?"} at step ${last?.step ?? "?"}`, 2);
      await say(`step 5's gate uses its own ${HELD_OUT_5.length} held-out questions: these ${HELD_OUT.length} plus ${HELD_OUT_5.length - HELD_OUT.length} closed-account questions`);
      await say("gates:");
      // A gate that promotes a version says so, in the word its step used ("promoted").
      for (const g of state.gates) {
        const failedStep = outcomes.find((x) => x.step === g.step)?.outcome === "FAILED";
        const butFailed = g.decision === "passed" && failedStep ? (g.step === 4 ? ", but the held-out check failed" : `, but step ${g.step} failed`) : "";
        await say(`- step ${g.step}, ${g.gate}: ${g.decision}${g.decision === "passed" && promotes(g.gate) && !failedStep ? " (promoted)" : ""}${butFailed}${g.why !== undefined ? `: ${g.why}` : ""}`);
      }
      await say(`rollback demonstration: ${state.rollback ?? "none"}`, 2);
      await say(RULE);
      for (const line of LIMITS) await say(line, 2);
      await say(RULE);
      for (const line of NEXT_STEPS) await say(line, 2);
    }
    if (serve !== undefined) {
      // S1b: each version's instructions as prompt versions on the same server (Studio's prompt routes).
      // Step 5's report, when step 5 ran (reports start at step `from`).
      const step5Report = from <= 5 ? reports[5 - from] : undefined;
      let pushed: string;
      try {
        pushed = await pushPromptVersions(serve, versions, step5Report?.ok === true ? step5Report : undefined, home);
      } catch (error) {
        pushed = `prompt versions not pushed: ${scrubPaths(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300)}`;
      }
      await say(`serve mode: ${serve.runs.length} runs recorded on ${serve.config.server}; ${pushed}`);
    }
    const ran = stepsWith("RAN");
    const failedSteps = stepsWith("FAILED");
    await say(`steps passed: ${stepsWith("PASSED").length}/${until - from + 1}` +
      (ran.length > 0 ? `; ran with the gate refusing (nothing changed): step ${ran.join(", ")}` : "") +
      (failedSteps.length > 0 ? `; failed: step ${failedSteps.join(", ")}` : "") +
      `; model calls: ${relay.calls} (cap ${MAX_MODEL_CALLS}), retried attempts: ${relay.drops}`);
    // A partial run (--from/--until) saves only to a fixture path given explicitly, never over the committed one.
    const full = until === STEPS.length && from === 1;
    // Serve mode saves only to a fixture path given explicitly, never over the committed one (its lines name the server).
    const saves = full || options.fixturePath !== undefined;
    if (mode === "live" && ok && saves && (serve === undefined || options.fixturePath !== undefined)) relay.save(fixturePath, lines.slice(1));
    else if (mode === "live" && full && ok && serve !== undefined) {
      await say(`not saved: ${shown(fixturePath)} is kept as it was, because a serve-mode run's lines name its server (--fixture=<path> saves one)`);
    } else if (mode === "live" && full) await say(`not saved: ${shown(fixturePath)} is kept as it was, because a step failed`);
    return { lines, said, reports, state, modelCalls: relay.calls, drops: relay.drops, ok, ...(serve !== undefined ? { served: [...serve.runs] } : {}) };
  } finally {
    if (progress !== undefined) clearInterval(progress);
    reporter?.onSayStart();
    if (serve !== undefined) {
      setServeSession(undefined);
      await serve.close();
    }
    await relay.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const mode: Mode | undefined = argv.includes("--live") ? "live" : argv.includes("--replay") ? "replay" : undefined;
  if (mode === undefined) {
    process.stderr.write("usage: demo.ts --live [--check-route] [--provider=anthropic|chat-completions] [--model=<id>] | --replay  [--fixture=<path>] [--pace=<ms>] [--until=<n>] [--runs-file=<path>]\n");
    process.exit(2);
  }
  const route = mode === "live" ? liveRoute(argv) : undefined;
  if (route !== undefined && "missing" in route) {
    process.stderr.write(`NEEDS-MODEL-ROUTE: set ${route.missing} (see examples/demos/rsi-journey/README.md)\n`);
    process.exit(3);
  }
  const serve = serveConfig(process.env);
  if (serve !== undefined && "missing" in serve) {
    process.stderr.write(`NEEDS-SERVE: OMEGA_JOURNEY_SERVE=1 needs ${serve.missing} (see examples/demos/rsi-journey/README.md)\n`);
    process.exit(3);
  }
  if (route !== undefined && argv.includes("--check-route")) {
    process.stdout.write(`model route: ${route.wire}, model ${route.model}\n`);
    process.exit(0);
  }
  const value = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const paceMs = Number(value("pace") ?? 0);
  const until = value("until") === undefined ? undefined : Number(value("until"));
  const from = value("from") === undefined ? undefined : Number(value("from"));
  const result = await runDemo(mode, {
    ...(value("fixture") !== undefined ? { fixturePath: value("fixture")! } : {}),
    ...(route !== undefined ? { live: route } : {}),
    paceMs: Number.isFinite(paceMs) ? paceMs : 0,
    ...(until !== undefined && Number.isFinite(until) ? { until } : {}),
    ...(from !== undefined && Number.isFinite(from) ? { from } : {}),
    ...(serve !== undefined ? { serve } : {})
  });
  // Serve mode: --runs-file=<path> keeps the runs it created (run id, entry, title) for record.sh's Console walk.
  const runsFile = value("runs-file");
  if (runsFile !== undefined && result.served !== undefined) writeFileSync(runsFile, `${JSON.stringify(result.served, null, 2)}\n`);
  process.exit(result.ok ? 0 : 1);
}
