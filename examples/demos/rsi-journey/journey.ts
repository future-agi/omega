// What the five steps of the journey share: the context each step gets, the state it hands to the
// next step, and what it reports. Each step lives in its own file (step1-build.ts ... step5-living.ts)
// and exports `run(ctx): Promise<StepReport>`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSpec, ToolDefinition } from "@omega/core";
import type { Mode, ModelRelay } from "./relay.ts";
import type { Results } from "./agent.ts";

export const OMEGA_BIN = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
/** The fixed clock of the journey: every proposal, gate and deployment is stamped with it. */
export const AT = "2026-11-28T12:00:00.000Z";

/** The agent as it stands between steps. Each step reads it and hands the next step its changed copy. */
export interface JourneyState {
  /** The current spec of the agent (its `model` is the relay's provider id). */
  spec: AgentSpec;
  /** Tools a step built that the spec may name (step 4's forged tool), beyond agent.ts BASE_TOOLS. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extraTools: ToolDefinition<any, any>[];
  /** The last held-out results of the current spec (set by step 1, updated by steps 2 to 4). */
  heldOut: Results;
  /** Held-out score after each step, for the end card, e.g. ["1/6", "3/6", ...]. */
  scores: { readonly step: number; readonly score: string }[];
  /** Each gate the journey ran and its decision, for the end card, e.g. "held-out gate: promote". */
  gates: { readonly step: number; readonly gate: string; readonly decision: "passed" | "refused"; readonly why?: string }[];
  /** How the last rollback was done and whether it was exact (step 5). */
  rollback?: string;
}

export interface StepContext {
  readonly mode: Mode;
  readonly relay: ModelRelay;
  /** Print one plain line (paced in a recording). */
  readonly say: (line: string) => Promise<void>;
  /** Start a new screen in the middle of a long step, with the step's header printed again. */
  readonly continued: (context: string) => Promise<void>;
  /** A scratch directory for this step (removed at the end). */
  readonly dir: string;
  /** A throwaway HOME for `omega` child processes. */
  readonly home: string;
  readonly state: JourneyState;
}

export interface StepReport {
  /** True when every check of the step passed. */
  readonly ok: boolean;
  /** The one plain result line printed after the step's lines. */
  readonly result: string;
  /** One line saying what the next step does with this step's outcome, printed after the result. */
  readonly next?: string;
  /** The checks of the step by name, for the test (each must be true). */
  readonly checks: Record<string, boolean>;
  /** Numbers the test asserts on (pass counts, exit codes, decisions). */
  readonly data: Record<string, unknown>;
}

export interface CommandRun { readonly exit: number | null; readonly stdout: string; readonly stderr: string }

/** Run the shipped `omega` CLI in `cwd`, with no model route variable and the given HOME. */
export function omega(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 900_000): Promise<CommandRun> {
  if (!existsSync(OMEGA_BIN)) throw new Error(`the omega CLI is not built (packages/cli/dist/index.js); run pnpm --filter "@omega/cli..." build`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OMEGA_BIN, ...args], { cwd, env, timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (exit) => resolve({ exit, stdout, stderr }));
  });
}

/** The scratch path of a file in the step's directory. */
export const at = (ctx: StepContext, name: string) => join(ctx.dir, name);
