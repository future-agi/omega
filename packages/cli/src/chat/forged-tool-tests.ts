/**
 * The test gate for a tool a society member writes as a `FORGED_TOOL:` marker (lead rulings 108 and 116): the tool is
 * saved only after its own tests RAN and PASSED, and they run only after the session's approval.
 *
 * For each tool, in order, at most MAX_FORGED_TOOLS_TESTED_PER_TURN tools per society turn:
 *  1. the admission check, then the shape of its tests (1 to 8 well-formed `{name, input, expected}`);
 *  2. the turn's tool-call budget, checked before anyone is asked and again after: each test counts as one call;
 *  3. the session's approval, asked once, exactly when a call of the tool would ask (forged-tool-test-approval.ts);
 *     a headless run, where nobody can answer, refuses instead of asking;
 *  4. each test runs `run(input)` in the forge sandbox (`runForgedToolTest`: scrubbed environment, reads confined to
 *     the sandbox root, network denied), FORGED_TOOL_TEST_TIMEOUT_MS each, FORGED_TOOL_TESTS_WALL_MS for all of the
 *     tool's tests together, and FORGED_TOOL_TEST_OUTPUT_BYTES of output, and must return exactly `expected`.
 * The first refusal is the reason the transcript, the run's lifecycle record and the next turn's members get.
 */
import type { TurnToolCallBudget } from "./turn-tool-call-budget.js";
import { admitForgedTool } from "./forge-admission.js";
import { canonicalJson, forgedToolTestsProblem, runForgedToolTest, type ForgeSandbox, type ForgedTool, type ForgedToolTest } from "./forged-tools.js";

/** At most this many tools have their tests run in one society turn; the rest are refused and may be offered again next turn. */
export const MAX_FORGED_TOOLS_TESTED_PER_TURN = 4;
/** How long one test may run before it is stopped. */
export const FORGED_TOOL_TEST_TIMEOUT_MS = 10_000;
/** How long all of one tool's tests may run together (the wall-time cap). */
export const FORGED_TOOL_TESTS_WALL_MS = 20_000;
/** How much one test may write to standard output and standard error together before it is stopped. */
export const FORGED_TOOL_TEST_OUTPUT_BYTES = 64 * 1024;

/** A tool the gate refused, and why: the sentence the transcript and the next turn's members get. */
export interface ForgedToolRefusal {
  readonly name: string;
  readonly reason: string;
}

/** A tool whose every test ran and passed, with how many tests that was. */
export interface ForgedToolPassed {
  readonly tool: ForgedTool;
  readonly tests: number;
}

/** The session's answer to "may this tool's tests run?" (forged-tool-test-approval.ts). */
export type ForgedToolTestApproval = { readonly approved: true } | { readonly approved: false; readonly reason: string };

/** What the gate needs from the turn that runs it. */
export interface ForgedToolTestGate {
  /** Asked once per tool, before any of its tests runs. */
  readonly approve: (tool: ForgedTool, tests: number) => Promise<ForgedToolTestApproval>;
  /** The turn's tool-call budget, when it has one: each test claims one call. */
  readonly budget?: Pick<TurnToolCallBudget, "claim" | "snapshot">;
  /** The turn's signal: a stopped turn stops the test that is running and runs no more. */
  readonly signal?: AbortSignal;
  /** Called as a tool's tests start (the live controller records it as a lifecycle event). */
  readonly onTestsStarted?: (name: string, tests: number) => void;
  /** The wall clock (a test seam). */
  readonly now?: () => number;
}

/** A value as the reason shows it: its JSON, cut at 200 characters with "…" when longer. */
function shown(value: unknown): string {
  const text = JSON.stringify(value ?? null) ?? String(value);
  return text.length > 200 ? `${textStart(text, 200)}…` : text;
}

const seconds = (ms: number): string => `${ms / 1000} s`;

/** Run one approved tool's tests, in order, under the wall-time cap; the first failure is the reason. */
async function runTests(sandbox: ForgeSandbox, tool: ForgedTool, tests: readonly ForgedToolTest[], gate: ForgedToolTestGate): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const now = gate.now ?? Date.now;
  const deadline = now() + FORGED_TOOL_TESTS_WALL_MS;
  for (const [index, test] of tests.entries()) {
    const left = deadline - now();
    if (left <= 0) return { ok: false, reason: `its tests ran past the ${seconds(FORGED_TOOL_TESTS_WALL_MS)} wall-time cap for one tool (${index} of ${tests.length} ran)` };
    const timeoutMs = Math.min(FORGED_TOOL_TEST_TIMEOUT_MS, left);
    const run = await runForgedToolTest(sandbox, tool, test.input, { timeoutMs, maxOutputBytes: FORGED_TOOL_TEST_OUTPUT_BYTES, ...(gate.signal !== undefined ? { signal: gate.signal } : {}) });
    if (run.stop === "unconfined") return { ok: false, reason: `${run.error ?? "the forge sandbox cannot confine a test"}, so its tests did not run` };
    if (run.stop === "cancelled") return { ok: false, reason: `the turn was stopped while test "${test.name}" ran` };
    if (run.stop === "output-cap") return { ok: false, reason: `test "${test.name}" failed: its output passed the ${FORGED_TOOL_TEST_OUTPUT_BYTES / 1024} KiB cap` };
    if (run.stop === "timed-out") {
      return { ok: false, reason: timeoutMs === FORGED_TOOL_TEST_TIMEOUT_MS
        ? `test "${test.name}" failed: it ran past the ${seconds(FORGED_TOOL_TEST_TIMEOUT_MS)} limit for one test`
        : `test "${test.name}" failed: it ran past the ${seconds(FORGED_TOOL_TESTS_WALL_MS)} wall-time cap for one tool's tests` };
    }
    if (!run.ok) return { ok: false, reason: `test "${test.name}" failed: the tool errored: ${run.error ?? "forged tool failed"}` };
    if (canonicalJson(run.output) !== canonicalJson(test.expected)) return { ok: false, reason: `test "${test.name}" failed: expected ${shown(test.expected)}, got ${shown(run.output)}` };
  }
  return { ok: true };
}

/**
 * Test the tools one society turn's members wrote, one tool at a time (the steps in the module comment): the tools
 * whose every test passed, and the refused ones with their reasons.
 */
export async function testForgedTools(sandbox: ForgeSandbox, tools: readonly ForgedTool[], gate: ForgedToolTestGate): Promise<{ readonly passed: ForgedToolPassed[]; readonly refused: ForgedToolRefusal[] }> {
  const passed: ForgedToolPassed[] = [];
  const refused: ForgedToolRefusal[] = [];
  let tested = 0;
  for (const tool of tools) {
    const refuse = (reason: string): void => { refused.push({ name: tool.name, reason }); };
    const admit = admitForgedTool({ name: tool.name, code: tool.code, description: tool.description });
    if (!admit.ok) { refuse(`the admission check refused it: ${admit.reason ?? "rejected"}`); continue; }
    const problem = forgedToolTestsProblem(tool);
    if (problem !== undefined) { refuse(problem); continue; }
    const tests = tool.tests as readonly ForgedToolTest[];
    if (tested >= MAX_FORGED_TOOLS_TESTED_PER_TURN) {
      refuse(`this turn already tested ${MAX_FORGED_TOOLS_TESTED_PER_TURN} tools, the most one turn tests, so its tests did not run; offer it again next turn`);
      continue;
    }
    if (gate.signal?.aborted === true) { refuse("the turn was stopped before its tests ran"); continue; }
    // The budget is checked before the card, so nobody approves a tool the budget then refuses, and again after it.
    const short = budgetShortfall(gate, tests.length);
    if (short !== undefined) { refuse(short); continue; }
    const approval = await gate.approve(tool, tests.length);
    if (!approval.approved) { refuse(approval.reason); continue; }
    const shortAfter = budgetShortfall(gate, tests.length);
    if (shortAfter !== undefined) { refuse(shortAfter); continue; }
    gate.budget?.claim(tests.length);
    tested += 1;
    gate.onTestsStarted?.(tool.name, tests.length);
    const verdict = await runTests(sandbox, tool, tests, gate);
    if (verdict.ok) passed.push({ tool, tests: tests.length });
    else refuse(verdict.reason);
  }
  return { passed, refused };
}

/** The transcript line for the tools a turn saved. */
export function forgedToolsSavedNotice(saved: readonly { readonly name: string; readonly tests: number }[]): string {
  const list = saved.map((s) => `${s.name} (${s.tests} test${s.tests === 1 ? "" : "s"})`).join(", ");
  return `🔧 forged + saved ${saved.length} tool(s) whose tests passed in the sandbox: ${list} — available next start (sandboxed, approval-gated).`;
}

/** The transcript message for the tools a turn's gate refused. */
export function forgedToolsRefusedNotice(refused: readonly ForgedToolRefusal[]): string {
  return `🔧 forged tool(s) refused, nothing saved for them:\n${refused.map((r) => `- ${r.name}: ${r.reason}`).join("\n")}`;
}

/** The transcript message, at start, for saved records that are not attached, each with its reason (`forgedToolRecordProblem`). */
export function forgedToolsNotAttachedNotice(records: readonly ForgedToolRefusal[]): string {
  return `🔧 forged tool(s) not attached; they stay in .omega/forged-tools.json:\n${records.map((r) => `- ${r.name}: ${r.reason}`).join("\n")}\n` +
    "A team-written tool is attached only while the test-result digest saved when its tests passed matches the record; its tests are not run again at start.";
}

/** What the next society turn's members read about the markers the last turn's gate refused. */
export function forgedToolRefusalFeedback(refused: readonly ForgedToolRefusal[]): string {
  return `Your team's last FORGED_TOOL marker(s) were refused, and nothing was saved for them:\n${refused.map((r) => `- ${r.name}: ${r.reason}`).join("\n")}\nA refused tool may be offered again in a later turn, with tests that pass.`;
}

/** Why the turn's tool-call budget cannot cover `tests` calls, or undefined when it can (or the turn has no budget). */
function budgetShortfall(gate: ForgedToolTestGate, tests: number): string | undefined {
  const left = gate.budget?.snapshot().remaining;
  return left !== undefined && left < tests
    ? `the turn's tool-call budget has ${left} call(s) left and its ${tests} test(s) need ${tests}, so they did not run; offer it again next turn`
    : undefined;
}
import { textStart } from "../society/text-start.js";
