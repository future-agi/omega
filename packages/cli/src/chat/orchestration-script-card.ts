/**
 * The approval card of `run_orchestration_script`. The card shows the whole script: every line, numbered, with each
 * character a terminal could hide, reorder or act on written as a visible `‹U+XXXX›` marker, so the bytes on screen
 * are the bytes that run. It pins the sha256 of those bytes (the gate records it, the tool checks it), reads the caps
 * exactly as the tool resolves them, and lists the agents and phases it can read off the script text.
 *
 * The card also shows the args the call passes, as `JSON.stringify(args, null, 2)`, escaped and numbered like the
 * script, with their byte count and sha256; the gate records that hash next to the script's, so an approval covers
 * this script with these args, the displayed run target, and the resolved caps and lane options.
 *
 * The agent and phase lists are a static reading aid, and the card says so; the full script is the authority.
 * A script the card cannot show whole (over {@link ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES}, or with a lone surrogate)
 * or args over the same cap get no card: the build returns a refusal with the reason code instead.
 */
import {
  ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES,
  orchestrationArgsCardText,
  orchestrationArgsSha256,
  orchestrationOptionsSha256,
  orchestrationScriptBytesProblem,
  orchestrationScriptSha256,
  type OrchestrationScriptCardCaps
} from "./orchestration-script-approval.js";
import { resolveOrchestrationScriptLimits, type OrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { orchestrationRunIdProblem, parseLaneOptions } from "./orchestration-script-tool.js";
import { orchestrationRunLaneCaps } from "./orchestration-script-run.js";
import { captureOrchestrationRoster, readOrchestrationRelaunchScriptHash, type OrchestrationRosterBinding } from "./orchestration-script-journal.js";
import { isOrchestrationLineTerminator, orchestrationNetworkWarningLine, readOrchestrationScriptAgents } from "./orchestration-script-scan.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

/** Stands for a phase name or agent id the script computes at run time. */
export const ORCHESTRATION_CARD_COMPUTED = "(computed)";

export { escapeOrchestrationScriptText } from "./orchestration-script-escape.js";
import { escapeOrchestrationScriptText } from "./orchestration-script-escape.js";

export type OrchestrationScriptCardRefusal =
  | "missing_script"
  | "script_too_large"
  | "script_not_well_formed"
  | "args_too_large"
  | "invalid_operator_limits"
  | "invalid_lane_tool_calls"
  | "invalid_carry_history"
  | "invalid_run_id"
  | "agent_roster_unavailable";

export type { OrchestrationScriptCardCaps } from "./orchestration-script-approval.js";

export type OrchestrationScriptCard =
  | {
    readonly ok: true;
    /** sha256 (hex) over the script's UTF-8 bytes: what an approval of this card records. */
    readonly scriptSha256: string;
    /** sha256 (hex) over the args text the card shows (`null` for no args): what an approval records next to the script's. */
    readonly argsSha256: string;
    /** sha256 (hex) over the displayed run target and effective caps and lane options. */
    readonly optionsSha256: string;
    /** Fingerprint of the read-only roster identified on the card. */
    readonly rosterBinding?: OrchestrationRosterBinding;
    readonly byteCount: number;
    readonly lineCount: number;
    /** Literal `phase("…")` names in script order, deduplicated; `(computed)` for a name the script builds. */
    readonly phases: readonly string[];
    /** Displayed agent IDs, plus `(computed)` if any direct call has a computed choice. */
    readonly agents: readonly string[];
    /** Parsed literal and default agent IDs, without the display marker for computed choices. */
    readonly staticAgentIds: readonly string[];
    readonly caps: OrchestrationScriptCardCaps;
    readonly runId?: string;
    /** The card body, every script line included. */
    readonly text: string;
  }
  | { readonly ok: false; readonly reason: OrchestrationScriptCardRefusal; readonly error: string };

export interface OrchestrationScriptCardOptions {
  /** The operator env the tool reads its cap ceilings from. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The roster the run checks agents against; an agent it would refuse is marked on the card. */
  readonly roster?: readonly ChatSubAgentDescriptor[];
}

const intOrUndefined = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) ? value : undefined);

/**
 * Builds the card for one `run_orchestration_script` input, or the reason no card can be shown. The approval gate
 * loads the parser first so the card can show a static reading of the agents.
 */
export function buildOrchestrationScriptCard(input: unknown, options: OrchestrationScriptCardOptions = {}): OrchestrationScriptCard {
  const fields = (typeof input === "object" && input !== null ? input : {}) as Readonly<Record<string, unknown>>;
  const script = fields.script;
  if (typeof script !== "string" || script.trim().length === 0) {
    return { ok: false, reason: "missing_script", error: "run_orchestration_script needs a non-empty `script`." };
  }
  const problem = orchestrationScriptBytesProblem(script);
  if (problem !== undefined) {
    return {
      ok: false,
      reason: problem,
      error: problem === "script_not_well_formed"
        ? "The script contains a lone UTF-16 surrogate, so its bytes cannot be shown or hashed exactly."
        : `The script is over the ${ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES}-byte cap of the approval card; split the work or pass data through args.`
    };
  }
  const argsText = orchestrationArgsCardText(fields.args);
  const argsBytes = Buffer.byteLength(argsText, "utf8");
  if (argsBytes > ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES) {
    return {
      ok: false,
      reason: "args_too_large",
      error: `The args are over the ${ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES}-byte cap of the approval card (as JSON with 2-space indent); pass less data.`
    };
  }
  const lanes = parseLaneOptions({ laneToolCalls: fields.laneToolCalls, carryHistory: fields.carryHistory });
  if ("error" in lanes) return { ok: false, reason: lanes.reason, error: lanes.error };
  const runIdProblem = orchestrationRunIdProblem(fields.runId);
  if (runIdProblem !== undefined) return { ok: false, ...runIdProblem };
  let limits: OrchestrationScriptLimits;
  try {
    const maxConcurrency = intOrUndefined(fields.maxConcurrency);
    const maxAgents = intOrUndefined(fields.maxAgents);
    const maxItems = intOrUndefined(fields.maxItems);
    limits = resolveOrchestrationScriptLimits(options.env ?? process.env, {
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      ...(maxAgents !== undefined ? { maxAgents } : {}),
      ...(maxItems !== undefined ? { maxItems } : {})
    });
  } catch (error) {
    return { ok: false, reason: "invalid_operator_limits", error: error instanceof Error ? error.message : String(error) };
  }
  const scriptSha256 = orchestrationScriptSha256(script);
  const byteCount = Buffer.byteLength(script, "utf8");
  const lines = script.split("\n");
  const phases = readPhases(script);
  const agentReading = readOrchestrationScriptAgents(script);
  const staticAgentIds = agentReading?.ids ?? [];
  const computed = agentReading?.computed === true ? [ORCHESTRATION_CARD_COMPUTED] : [];
  const agents = [...staticAgentIds, ...computed];
  const agentLabels = [...staticAgentIds.map((id) => agentLabel(id, options.roster)), ...computed];
  const laneCaps = orchestrationRunLaneCaps(limits);
  const caps: OrchestrationScriptCardCaps = {
    maxAgents: laneCaps.maxLanesPerRun,
    maxConcurrency: laneCaps.maxConcurrentLanes,
    maxItems: limits.maxItems,
    ...(lanes.laneToolCalls !== undefined ? { laneToolCalls: lanes.laneToolCalls } : {}),
    carryHistory: lanes.carryHistory
  };
  const runId = typeof fields.runId === "string" ? fields.runId : undefined;
  const width = Math.max(4, String(lines.length).length);
  const argsSha256 = orchestrationArgsSha256(fields.args);
  const argsLines = argsText.split("\n");
  const argsWidth = Math.max(4, String(argsLines.length).length);
  const noArgs = argsText === "null";
  let rosterBinding: OrchestrationRosterBinding | undefined;
  try {
    if (options.roster !== undefined) rosterBinding = captureOrchestrationRoster(options.roster);
  } catch {
    return { ok: false, reason: "agent_roster_unavailable", error: "The dispatchable agent roster could not be read for approval." };
  }
  const text = [
    `Orchestration script · ${byteCount} bytes · ${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
    `sha256 ${scriptSha256}`,
    `Agents it names: ${agentReading === undefined ? "not checked" : agentLabels.join(", ") || "none"} (read from the script text; the script below is what runs)`,
    ...(rosterBinding === undefined ? [] : [`Agents it is allowed to start (read-only list, sha256 ${rosterBinding.fingerprint.slice(0, 12)}): ${rosterBinding.agents.map(([id]) => escapeOrchestrationAgentId(id)).join(", ") || "none"}`]),
    `Progress steps it names (phase): ${phases.length > 0 ? phases.map(escapeOrchestrationScriptText).join(", ") : "none named"}`,
    `Limits if it starts agents: up to ${caps.maxAgents} agents in total · ${caps.maxConcurrency} at once · ${caps.maxItems} items per parallel or pipeline`,
    `Each agent it starts: ${caps.laneToolCalls !== undefined ? `up to ${caps.laneToolCalls} tool ${caps.laneToolCalls === 1 ? "call" : "calls"}` : "shares the turn's tool-call allowance"} · ${caps.carryHistory ? "begins with the chat history" : "begins without the chat history"}`,
    `Run: ${runId !== undefined ? `relaunch of ${escapeOrchestrationScriptText(runId)}` : "new run"}`,
    noArgs ? "Args: none" : `Args: ${argsBytes} bytes · ${argsLines.length} ${argsLines.length === 1 ? "line" : "lines"} · sha256 ${argsSha256}`,
    ...[orchestrationNetworkWarningLine(script)].filter((line): line is string => line !== undefined),
    "Script (every byte; ‹U+XXXX› marks an escaped character):",
    ...lines.map((line, index) => `${String(index + 1).padStart(width, " ")} │ ${escapeOrchestrationScriptText(line)}`),
    ...(noArgs ? [] : [
      "Args (every byte; ‹U+XXXX› marks an escaped character):",
      ...argsLines.map((line, index) => `${String(index + 1).padStart(argsWidth, " ")} │ ${escapeOrchestrationScriptText(line)}`)
    ])
  ].join("\n");
  return {
    ok: true, scriptSha256, argsSha256, optionsSha256: orchestrationOptionsSha256(runId, caps),
    byteCount, lineCount: lines.length, phases, agents, staticAgentIds, caps,
    ...(runId !== undefined ? { runId } : {}),
    ...(rosterBinding !== undefined ? { rosterBinding } : {}),
    text
  };
}

/** Escapes a parsed agent ID for a single line of approval text. */
export function escapeOrchestrationAgentId(id: string): string {
  return escapeOrchestrationScriptText(id).replaceAll("\n", "‹U+000A›");
}

function agentLabel(id: string, roster: readonly ChatSubAgentDescriptor[] | undefined): string {
  const shown = escapeOrchestrationAgentId(id);
  if (roster === undefined) return shown;
  const entry = roster.find((agent) => agent.id === id);
  if (entry === undefined) return `${shown} (not in the roster; the run refuses it)`;
  return entry.scope === "read-only" ? shown : `${shown} (not read-only; the run refuses it)`;
}

/**
 * The script with the insides of comments, string literals and template literals blanked to spaces (quotes and
 * delimiters kept), the same length as the script, so a pattern search does not match text inside a prompt.
 */
function maskScript(script: string): string {
  const out = script.split("");
  let i = 0;
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k += 1) if (!isOrchestrationLineTerminator(out[k])) out[k] = " ";
  };
  while (i < script.length) {
    const ch = script[i]!;
    const next = script[i + 1];
    if (ch === "/" && next === "/") {
      let stop = i + 2;
      while (stop < script.length && !isOrchestrationLineTerminator(script[stop])) stop += 1;
      blank(i, stop);
      i = stop;
    } else if (ch === "/" && next === "*") {
      const end = script.indexOf("*/", i + 2);
      const stop = end < 0 ? script.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < script.length && script[j] !== ch && (ch === "`" || script[j] !== "\n")) j += script[j] === "\\" ? 2 : 1;
      blank(i + 1, Math.min(j, script.length));
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out.join("");
}

/** A string literal starting at `at` (a quote in the masked text), or undefined. */
function literalAt(script: string, masked: string, at: number): { readonly value: string; readonly end: number } | undefined {
  const quote = masked[at];
  if (quote !== '"' && quote !== "'") return undefined;
  const close = masked.indexOf(quote, at + 1);
  if (close < 0) return undefined;
  return { value: script.slice(at + 1, close), end: close + 1 };
}

const skipSpace = (masked: string, at: number): number => {
  let i = at;
  while (i < masked.length && /\s/u.test(masked[i]!)) i += 1;
  return i;
};

/** The script's literal and computed phase names, for the card only. */
function readPhases(script: string): readonly string[] {
  const masked = maskScript(script);
  const phases: string[] = [];
  for (const match of masked.matchAll(/(?<![\w$.])phase\s*\(/gu)) {
    if (/\bfunction\s*$/u.test(masked.slice(Math.max(0, match.index - 20), match.index))) continue;
    const literal = literalAt(script, masked, skipSpace(masked, match.index + match[0].length));
    const name = literal !== undefined && masked[skipSpace(masked, literal.end)] === ")" ? literal.value.slice(0, 120) : ORCHESTRATION_CARD_COMPUTED;
    if (!phases.includes(name)) phases.push(name);
  }
  return phases;
}

/** Add journal context to a validated card's display only; the approval still binds the proposed call. */
export async function renderOrchestrationScriptCard(
  card: Extract<OrchestrationScriptCard, { ok: true }>, workspaceRoot: string | undefined
): Promise<string> {
  const { runId, scriptSha256, text } = card;
  if (runId === undefined) return text;
  const prior = workspaceRoot === undefined ? undefined : await readOrchestrationRelaunchScriptHash(workspaceRoot, runId);
  if (prior?.kind !== "comparable") {
    const reason = prior?.kind === "too_large" ? "is too large to compare" : "could not be read for comparison";
    return `journal_unreadable: The journal for ${runId} ${reason}. Use /scripts inspect ${runId} to check it.\n${text}`;
  }
  if (prior.scriptHash === scriptSha256) return text;
  const priorAttempt = prior.approved ? "approved" : "journaled";
  return `Changed since run ${runId}: the script differs from the ${priorAttempt} attempt ` +
    `(sha256 ${prior.scriptHash.slice(0, 12)} -> ${scriptSha256.slice(0, 12)}). ` +
    "Approval will not start an attempt: this run is bound to its original script and will be refused with journal_binding_mismatch. " +
    `Call run_orchestration_script without runId to start a new run with this script.\n${text}`;
}

/**
 * The approval factor for a script card, read the way the card reads agents. `orchestration_script_no_agents` only
 * when the parser read the script, found no `agent(…)` call (literal, default or computed) and the word "agent" does
 * not appear anywhere in the script text; otherwise `orchestration_script`, which says the script can start read-only
 * agents. The factor picks the headline sentence only: the card, the hashes and the approval binding do not use it.
 */
export function orchestrationScriptApprovalFactor(script: unknown): "orchestration_script" | "orchestration_script_no_agents" {
  if (typeof script !== "string" || /agent|\\u/iu.test(script)) return "orchestration_script";
  const reading = readOrchestrationScriptAgents(script);
  return reading !== undefined && reading.ids.length === 0 && !reading.computed ? "orchestration_script_no_agents" : "orchestration_script";
}
