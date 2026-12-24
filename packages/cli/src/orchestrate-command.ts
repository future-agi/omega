import { } from "node:fs/promises";
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationScheduler,
  type AgentOrchestrationSchedulerInput,
  type CreateAgentOrchestrationPlanInput,
  type InteractionTrace,
  type JsonObject,
} from "@omega/core";

/**
 * `omega orchestrate run` — the CLI driver for the autonomous
 * orchestration scheduler.
 *
 * Consumes `createAgentOrchestrationScheduler` from `@omega/core` (via the
 * barrel) and runs ONE gated scheduler cycle.
 *
 * Fail-closed `--check` mode:
 *   - exits 0  when the cycle status is `"dispatched"` or `"empty"`.
 *   - exits 1  when the cycle status is `"gated"` (i.e. the orchestration
 *     receipt was `blocked` or `needs_review`), WITHOUT dispatching.
 *
 * Clock injection:
 *   `--now <iso-timestamp>` pins the scheduler clock, enabling deterministic
 *   tests and replay without real wall-clock dependencies.
 *
 * Plan source:
 *   `--plan <file.json>`   — a persisted `CreateAgentOrchestrationPlanInput`
 *                            JSON object (the minimal plan-input shape).
 *   `--plan-json <inline>` — the same shape as an inline JSON string.
 */

// ---------------------------------------------------------------------------
// Public io seam (mirrors the house pattern from workers-recovery-command.ts)
// ---------------------------------------------------------------------------

export interface OrchestrateCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function orchestrateCommand(
  args: readonly string[],
  io: OrchestrateCommandIo = { stdout: process.stdout }
): Promise<number> {
  const subcommand = args[0] ?? "help";

  if (
    subcommand === "help" ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    printOrchestrateHelp(io);
    return 0;
  }

  if (subcommand !== "run") {
    throw new Error(
      `Unknown orchestrate subcommand: ${subcommand}. Try: omega orchestrate run --plan plan.json [--check] [--now 2026-01-01T00:00:00.000Z] [--json]`
    );
  }

  return orchestrateRun(args.slice(1), io);
}

// ---------------------------------------------------------------------------
// `run` subcommand
// ---------------------------------------------------------------------------

async function orchestrateRun(
  args: readonly string[],
  io: OrchestrateCommandIo
): Promise<number> {
  // --- parse flags ----------------------------------------------------------
  const isCheck = hasFlag(args, "--check");
  const asJson = hasFlag(args, "--json");
  const nowArg = valueAfter(args, "--now");

  // Deterministic injected clock — required for tests; defaults to wall clock.
  const clock: () => string =
    nowArg !== undefined
      ? () => nowArg
      : () => new Date().toISOString();

  // --- load plan input -------------------------------------------------------
  const planInput = await loadPlanInput(args);

  // --- build the plan --------------------------------------------------------
  const createdAt = clock();
  const plan = createAgentOrchestrationPlan({
    ...planInput,
    ...(planInput.createdAt === undefined ? { createdAt } : {}),
  });

  // --- load optional pre-built trace (for replay / ready-state testing) ------
  const trace = await loadTrace(args);

  // --- construct + run scheduler ---------------------------------------------
  const schedulerInput: AgentOrchestrationSchedulerInput = {
    plan,
    ...(trace !== undefined ? { trace } : {}),
    clock,
    ...(isJsonObject(planInput.metadata)
      ? { metadata: planInput.metadata }
      : {}),
  };

  const scheduler = createAgentOrchestrationScheduler(schedulerInput);
  const result = await scheduler.runCycle();

  // --- fail-closed check gate ------------------------------------------------
  const exitCode = resolveExitCode(result.status, isCheck);

  // --- output ----------------------------------------------------------------
  if (asJson) {
    const response: JsonObject = cleanJson({
      action: "orchestrate.run",
      status: result.status,
      receiptStatus: result.orchestrationReceipt.status,
      gateBlockers:
        result.gateBlockers.length > 0 ? result.gateBlockers : undefined,
      decision: result.decision ?? null,
      societyReceiptId: result.societyReceipt?.receiptId ?? undefined,
    });
    io.stdout?.write(`${JSON.stringify(response, null, 2)}\n`);
  } else {
    printHuman(result, io);
  }

  return exitCode;
}

// ---------------------------------------------------------------------------
// Human-readable output
// ---------------------------------------------------------------------------

function printHuman(
  result: Awaited<ReturnType<ReturnType<typeof createAgentOrchestrationScheduler>["runCycle"]>>,
  io: OrchestrateCommandIo
): void {
  const { status, orchestrationReceipt, decision } = result;

  if (status === "dispatched") {
    io.stdout?.write(
      `Orchestration cycle dispatched (receipt: ${orchestrationReceipt.receiptId}):\n`
    );
    if (decision !== undefined) {
      io.stdout?.write(`  decision: ${decision.decisionId}\n`);
      io.stdout?.write(`  plan: ${decision.planId}\n`);
      io.stdout?.write(
        `  dispatched: ${decision.dispatched.length} work item(s)\n`
      );
      if (decision.dissentMemberIds.length > 0) {
        io.stdout?.write(
          `  dissent: ${decision.dissentMemberIds.join(", ")}\n`
        );
      }
      if (decision.rationale !== undefined) {
        io.stdout?.write(`  rationale: ${decision.rationale}\n`);
      }
    }
    return;
  }

  if (status === "gated") {
    io.stdout?.write(
      `Orchestration cycle GATED (receipt status: ${orchestrationReceipt.status}):\n`
    );
    for (const blocker of result.gateBlockers) {
      io.stdout?.write(`  blocker: ${blocker}\n`);
    }
    return;
  }

  // status === "empty"
  io.stdout?.write(
    `Orchestration cycle empty (receipt: ${orchestrationReceipt.receiptId}) — no work items dispatched.\n`
  );
}

// ---------------------------------------------------------------------------
// Exit-code resolution (fail-closed on gated when --check)
// ---------------------------------------------------------------------------

function resolveExitCode(
  status: "dispatched" | "gated" | "empty",
  isCheck: boolean
): number {
  if (status === "gated" && isCheck) {
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Plan loading
// ---------------------------------------------------------------------------

async function loadTrace(
  args: readonly string[]
): Promise<InteractionTrace | undefined> {
  const tracePath =
    valueAfter(args, "--trace") ??
    valueAfter(args, "--trace-file");

  if (tracePath !== undefined) {
    const raw = await readJsonInput(tracePath, "omega orchestrate");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("Trace input must be a JSON object.");
    }
    return raw as InteractionTrace;
  }

  const inlineJson =
    valueAfter(args, "--trace-json") ??
    valueAfter(args, "--json-trace");

  if (inlineJson !== undefined) {
    const raw = JSON.parse(inlineJson) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("Trace input must be a JSON object.");
    }
    return raw as InteractionTrace;
  }

  return undefined;
}

async function loadPlanInput(
  args: readonly string[]
): Promise<CreateAgentOrchestrationPlanInput> {
  const planPath =
    valueAfter(args, "--plan") ??
    valueAfter(args, "--plan-file") ??
    valueAfter(args, "--input");

  if (planPath !== undefined) {
    const raw = await readJsonInput(planPath, "omega orchestrate");
    return validatePlanInput(raw);
  }

  const inlineJson = valueAfter(args, "--plan-json") ?? valueAfter(args, "--json-plan");
  if (inlineJson !== undefined) {
    const raw = JSON.parse(inlineJson) as unknown;
    return validatePlanInput(raw);
  }

  throw new Error(
    "orchestrate run requires --plan <file.json> or --plan-json <inline-json>."
  );
}

function validatePlanInput(raw: unknown): CreateAgentOrchestrationPlanInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Plan input must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj["objective"] !== "string" || obj["objective"].trim() === "") {
    throw new Error('Plan input must have a non-empty string "objective" field.');
  }
  if (!Array.isArray(obj["participants"])) {
    throw new Error('Plan input must have a "participants" array.');
  }
  if (!Array.isArray(obj["workItems"])) {
    throw new Error('Plan input must have a "workItems" array.');
  }
  return raw as CreateAgentOrchestrationPlanInput;
}

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

function printOrchestrateHelp(io: OrchestrateCommandIo): void {
  io.stdout?.write(`Usage:
  omega orchestrate run --plan <plan-input.json> [--trace <trace.json>] [--check] [--now <iso>] [--json]
  omega orchestrate run --plan-json '<inline-json>' [--trace-json '<inline-json>'] [--check] [--now <iso>] [--json]

Runs ONE gated orchestration-scheduler cycle against the given plan input:
  1. Builds the orchestration receipt (composed from @omega/core).
  2. Fail-closed gate: if the receipt is not "ready", the cycle is "gated"
     and nothing is dispatched.
  3. If ready, dispatches work items and writes the decision record (with
     dissent member ids carried first-class).

Flags:
  --plan <file>        Path to a CreateAgentOrchestrationPlanInput JSON file.
  --plan-json <json>   Inline CreateAgentOrchestrationPlanInput JSON string.
  --trace <file>       Optional pre-built InteractionTrace JSON file (for
                       replay or testing completed-run receipts).
  --trace-json <json>  Inline InteractionTrace JSON (same as --trace for
                       inline use in tests and CI).
  --check              Exit non-zero (1) when the cycle is gated; exit 0
                       when it is dispatched or empty (fail-closed gate).
  --now <iso>          Inject a deterministic ISO timestamp as the scheduler
                       clock (required for deterministic tests).
  --json               Emit machine-readable JSON to stdout.

Exit codes:
  0  Cycle dispatched or empty (or any status without --check).
  1  Cycle gated (blocked/needs_review) when --check is set.
`);
}

// ---------------------------------------------------------------------------
// Argument helpers (no dependency on any non-barrel code)
// ---------------------------------------------------------------------------

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanJson(value: Record<string, unknown>): JsonObject {
  return JSON.parse(
    JSON.stringify(value, (_key, item) =>
      item === undefined ? undefined : item
    )
  ) as JsonObject;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
