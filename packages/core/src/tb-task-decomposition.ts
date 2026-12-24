/**
 * tb-task-decomposition.ts — omega-tb-task-decomposition/v0
 *
 * "Society of agents" decomposition for Terminal-Bench hard/multi-step tasks.
 *
 * Design principles:
 * - Wise decomposition: default-single. Only fan out when the task is genuinely
 *   multi-step (multiple independent deliverables, build+test pipelines, multi-file
 *   operations, or explicit domain-pipeline structure). Overhead + inter-agent noise
 *   HURTS atomic tasks — do NOT over-decompose.
 * - Default-OFF: decomposeTbTask and planSocietyDispatch produce pure data structures;
 *   no side effects, no real I/O unless the caller drives it.
 * - Deterministic given an injected model: the same fake model always produces the same
 *   decomposition and plan. Real LLM calls are owner-gated; tests inject a fake model.
 * - Fail-closed: model abstain/error → mode:"single" (safest fallback for TB execution).
 * - Composes agent-orchestration.ts (createAgentOrchestrationPlan + types) rather than
 *   reimplementing the scheduler.
 *
 * @module tb-task-decomposition
 */

import {
  createAgentOrchestrationPlan,
  type CreateAgentOrchestrationPlanInput,
  type AgentOrchestrationPlan,
  type AgentOrchestrationWorkItemInput,
  type AgentOrchestrationParticipantInput,
} from "./agent-orchestration.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL = "omega-tb-task-decomposition/v0" as const;

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/**
 * The role a subtask worker plays in the society.
 * Roles are chosen to match Terminal-Bench multi-step task structures:
 * - explore: gather information, read files, probe environment
 * - implement: write code, create files, run build steps
 * - test: run tests, verify correctness, check output
 * - fix: diagnose failures from test results and patch code
 * - package: bundle artifacts, write final outputs, clean up
 * - review: validate overall result meets the original objective
 */
export type SubtaskRole = "explore" | "implement" | "test" | "fix" | "package" | "review";

/**
 * THE role vocabulary. This is the ONE source of truth: it is what
 * {@link isValidRole} validates against AND what callers must advertise to a
 * planner. Advertising a different vocabulary than we validate silently
 * discards every plan the planner produces — see `normalizeSubtaskRole`.
 */
export const SUBTASK_ROLES: readonly SubtaskRole[] = [
  "explore", "implement", "test", "fix", "package", "review",
];

/**
 * Synonyms accepted from planners and from society role rosters, mapped onto
 * the canonical vocabulary. A roster that speaks "researcher/implementer/critic"
 * and a validator that speaks "explore/implement/review" are the SAME set once
 * they are read through this table.
 */
const ROLE_ALIASES: Readonly<Record<string, SubtaskRole>> = {
  // explore
  research: "explore", researcher: "explore", investigate: "explore",
  investigator: "explore", analyst: "explore", analyse: "explore", analyze: "explore",
  gather: "explore", scout: "explore", discovery: "explore", explorer: "explore",
  // implement
  implementer: "implement", implementation: "implement", build: "implement",
  builder: "implement", developer: "implement", engineer: "implement",
  author: "implement", writer: "implement", coder: "implement",
  // test
  tester: "test", verify: "test", verifier: "test", validate: "test",
  validator: "test", qa: "test", check: "test",
  // fix
  fixer: "fix", debug: "fix", debugger: "fix", repair: "fix", patch: "fix",
  // package
  packager: "package", bundle: "package", assemble: "package",
  assembler: "package", synthesize: "package", synthesizer: "package",
  deliver: "package", compile: "package", integrator: "package",
  // A manager/coordinator in a society owns the integrated final deliverable.
  manager: "package", coordinator: "package", lead: "package", orchestrator: "package",
  // review
  reviewer: "review", critic: "review", critique: "review", auditor: "review",
  audit: "review", evaluator: "review", judge: "review",
};

/**
 * Normalize any role string onto the canonical vocabulary.
 * Returns undefined only when the value is neither canonical nor a known alias.
 */
export function normalizeSubtaskRole(value: unknown): SubtaskRole | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (VALID_ROLES.has(key as SubtaskRole)) return key as SubtaskRole;
  const alias = ROLE_ALIASES[key];
  if (alias !== undefined) return alias;
  // "independent-reviewer-2" / "research-lead" — take the leading word.
  const head = key.split("-")[0] ?? "";
  if (VALID_ROLES.has(head as SubtaskRole)) return head as SubtaskRole;
  return ROLE_ALIASES[head];
}

/**
 * How well a subtask role fits a society-member role, in [0, 1].
 * 1 = same canonical role, 0.75 = textual prefix relation, 0 = unrelated.
 * PURE. Used by assignment so bids reflect FITNESS, not array position.
 */
export function subtaskRoleAffinity(subtaskRole: string, memberRole: string): number {
  const a = normalizeSubtaskRole(subtaskRole);
  const b = normalizeSubtaskRole(memberRole);
  if (a !== undefined && b !== undefined && a === b) return 1;
  const ra = subtaskRole.trim().toLowerCase();
  const rb = memberRole.trim().toLowerCase();
  if (ra.length > 0 && rb.length > 0 && (ra.startsWith(rb) || rb.startsWith(ra))) return 0.75;
  return 0;
}

/** A non-fatal problem found while parsing/normalizing a decomposition. */
export interface DecompositionDiagnostic {
  readonly code:
    | "role-normalized"
    | "child-rejected-unknown-role"
    | "child-rejected-malformed"
    /** Not reported any more: a part with an id that is already used gets an id of its own (`child-id-repeated`). */
    | "child-rejected-duplicate-id"
    | "child-id-repeated"
    | "child-rejected-duplicate-objective"
    | "dependency-dropped"
    | "plan-too-small"
    | "fallback-lanes-collapsed"
    | "decomposition-substituted"
    | "execution-dependent-subtask"
    | "chain-without-reason";
  readonly message: string;
  readonly subtaskId?: string;
}

/** Sink for {@link DecompositionDiagnostic}s. Never throws on the caller's behalf. */
export type DecompositionDiagnosticSink = (diagnostic: DecompositionDiagnostic) => void;

function emitDiagnostic(sink: DecompositionDiagnosticSink | undefined, diagnostic: DecompositionDiagnostic): void {
  if (sink === undefined) return;
  try {
    sink(diagnostic);
  } catch {
    // A broken sink must never change the decomposition outcome.
  }
}

/** A single ordered subtask in a society decomposition. */
export interface OrderedSubtask {
  /** Stable id within this decomposition (e.g. "subtask-1"). */
  readonly id: string;
  /** What this subtask must accomplish. */
  readonly objective: string;
  /** The worker role assigned to this subtask. */
  readonly role: SubtaskRole;
  /**
   * Ids of subtasks that must complete before this one begins.
   * Empty array = can run immediately (no dependency).
   */
  readonly dependsOn: readonly string[];
  /**
   * Falsifiable success criterion for this subtask; used to gate
   * the next subtask in the dependency chain.
   */
  readonly successCriterion: string;
}

/** A society-mode decomposition. */
export interface TbTaskDecompositionSociety {
  readonly mode: "society";
  /** Ordered subtasks, earliest-runnable first (topological pre-sort). */
  readonly subtasks: readonly OrderedSubtask[];
  /** Human-readable rationale for why this task was decomposed. */
  readonly rationale: string;
}

/** A single-agent passthrough (no decomposition needed). */
export interface TbTaskDecompositionSingle {
  readonly mode: "single";
}

/** Union of the two decomposition outcomes. */
export type TbTaskDecomposition = TbTaskDecompositionSingle | TbTaskDecompositionSociety;

/** Input to `decomposeTbTask`. */
export interface DecomposeTbTaskInput {
  /** The raw Terminal-Bench task instruction as given to the agent. */
  readonly taskInstruction: string;
  /**
   * Optional snapshot of the environment (e.g. pwd, file tree summary).
   * Surfaced in the model prompt when present.
   */
  readonly environmentSnapshot?: string;
  /**
   * Optional explicit complexity signals from the harness (e.g. labels from
   * the task metadata). Surfaced in the model prompt when present.
   */
  readonly complexitySignals?: readonly string[];
  /**
   * Injected model provider. MUST be a deterministic fake in tests.
   * When omitted the function falls back to mode:"single" (safest default).
   */
  readonly model?: ModelProvider;
  /**
   * When true the planner is told fan-out is WANTED (the caller has already
   * decided this work is a society). Without it the system prompt says "bias
   * strongly toward single-agent" while the caller's message says "decompose
   * into at least two subtasks" — a self-contradicting request.
   */
  readonly preferDecomposition?: boolean;
  /**
   * The fewest subtasks a usable society plan has. Default 2: a plan with one subtask has no benefit over
   * a single agent, returns `single`, and is reported as `plan-too-small`. `runSociety` passes its own
   * `minimumSubtasks` (default 1), so a one-subtask plan runs there as one lane. Read as
   * `max(1, floor(minimumSubtasks))`; a value that is not a finite number counts as 2.
   */
  readonly minimumSubtasks?: number;
  /** Receives non-fatal parse/normalization problems. Never changes the outcome. */
  readonly onDiagnostic?: DecompositionDiagnosticSink;
  /**
   * Refuse the `OMEGA_SOCIETY_DECOMPOSITION_JSON:` escape hatch in `taskInstruction`.
   *
   * That marker lets a plan be carried inside the instruction TEXT and overrides the injected model
   * entirely. The instruction is composed from the caller's own goal, so on any path where the plan
   * has already been decided and gated by the host, honouring a plan found in the goal string would
   * let the caller replace the gated plan with one that passed nothing. Set by callers whose
   * decomposition is fixed (see `SocietyRuntimeOptions.decompositionAuthority`).
   */
  readonly refuseInstructionDecomposition?: boolean;
}

/**
 * An execution plan that the bridge can use to run a society decomposition.
 * Built by composing `createAgentOrchestrationPlan` — no scheduler logic is
 * duplicated here.
 */
export interface TbSocietyDispatchPlan {
  readonly protocol: typeof OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL;
  /** The decomposition this plan was built from. */
  readonly decomposition: TbTaskDecompositionSociety;
  /**
   * The underlying orchestration plan produced by `createAgentOrchestrationPlan`.
   * Each subtask maps to exactly one work item; dependencies are preserved.
   */
  readonly orchestrationPlan: AgentOrchestrationPlan;
  /**
   * Execution waves: subtasks grouped by the wave they can start in.
   * Wave 0 = no dependencies (run first); wave N = can start after all
   * of their dependsOn subtasks have completed their preceding waves.
   */
  readonly waves: readonly (readonly string[])[];
}

// ---------------------------------------------------------------------------
// Complexity heuristics (deterministic, no model required)
// ---------------------------------------------------------------------------

/**
 * Returns true when the task looks multi-step based on textual signals alone.
 * This is the FIRST gate: tasks that fail even this gate stay single-agent.
 * Tasks that pass ALSO go through the model for a richer decomposition prompt —
 * the model can still decide "single" if it judges the task atomic.
 */
function looksMultiStep(instruction: string, signals: readonly string[]): boolean {
  const text = instruction.toLowerCase();

  // Explicit multi-step conjunctions
  const stepPatterns = [
    /\b(then|after that|next|finally|and then|and also)\b/,
    /\bstep\s*\d+\b/,
    /^\s*\d+\.\s/m,            // numbered list in the instruction
  ];

  // Multiple distinct deliverable verbs
  const deliverableVerbs = [
    "build", "implement", "write", "create", "test", "run", "verify",
    "package", "deploy", "install", "compile", "generate", "fix", "debug",
    "refactor", "migrate",
  ];
  let verbCount = 0;
  for (const verb of deliverableVerbs) {
    if (new RegExp(`\\b${verb}\\b`).test(text)) {
      verbCount++;
    }
    if (verbCount >= 3) {
      break;
    }
  }

  // Pipeline / domain compound patterns
  const pipelinePatterns = [
    /\b(build|compile)\b.{0,80}\b(test|verify|check)\b/s,
    /\b(write|create)\b.{0,80}\b(run|execute|test)\b/s,
    /\bmulti.?file\b/,
    /\bmultiple\s+(files?|modules?|components?|endpoints?)\b/,
    /\bend.?to.?end\b/,
    /\bpipeline\b/,
    /\bworkflow\b/,
    /\bsetup.{0,40}(and|then).{0,40}(test|run|verify)\b/s,
  ];

  const hasStepPattern = stepPatterns.some((re) => re.test(text));
  const hasPipelinePattern = pipelinePatterns.some((re) => re.test(text));
  const hasEnoughVerbs = verbCount >= 3;

  // Complexity signals from harness (e.g. "multi-step", "hard", "pipeline")
  const signalText = signals.map((s) => s.toLowerCase()).join(" ");
  const hasComplexSignal = /\b(multi.?step|pipeline|multi.?file|complex|hard)\b/.test(signalText);

  return hasStepPattern || hasPipelinePattern || hasEnoughVerbs || hasComplexSignal;
}

// ---------------------------------------------------------------------------
// Model prompt + response parsing
// ---------------------------------------------------------------------------

const DECOMPOSITION_BIAS_SINGLE = `IMPORTANT: Bias strongly toward single-agent. Only decompose when the task has MULTIPLE
INDEPENDENT deliverables or an explicit build→test→fix pipeline. Never decompose simple
one-objective tasks.`;

const DECOMPOSITION_BIAS_MULTI = `The caller has already decided this work runs as a society, so DO decompose it.
Each subtask must be a MATERIALLY DIFFERENT piece of work with its own deliverable —
never restate the overall goal in more than one subtask, and never distinguish two
subtasks only by a number. If you truly cannot find two different pieces of work,
answer {"mode": "single"} rather than emitting near-identical subtasks.`;

function decompositionSystemPrompt(preferDecomposition: boolean): string {
  return DECOMPOSITION_SYSTEM_PROMPT_TEMPLATE
    .replace("__BIAS__", preferDecomposition ? DECOMPOSITION_BIAS_MULTI : DECOMPOSITION_BIAS_SINGLE)
    .replace("__ROLES__", SUBTASK_ROLES.join("|"));
}

const DECOMPOSITION_SYSTEM_PROMPT_TEMPLATE = `You are a task decomposition planner for a terminal agent.
Given a terminal task instruction, decide if the task is genuinely multi-step (requiring a
"society of agents" with ordered subtasks) or atomic (should stay as a single agent).

__BIAS__

When decomposing, respond with valid JSON in this exact format:
{
  "mode": "society",
  "rationale": "<why this task requires multiple agents>",
  "subtasks": [
    {
      "id": "subtask-1",
      "objective": "<what this subtask must accomplish>",
      "role": "<__ROLES__>",
      "dependsOn": [],
      "successCriterion": "<falsifiable success check>"
    }
  ]
}

When keeping single-agent, respond with:
{"mode": "single"}

Rules for subtask ordering:
- id must be "subtask-N" (N starting from 1)
- dependsOn contains ids of subtasks that must finish first
- The first subtask(s) must have empty dependsOn arrays
- Subtasks must be listed in topological order (dependencies before dependents)
- Maximum 6 subtasks; prefer 3-4 for typical multi-step tasks`;

function buildDecompositionPrompt(input: DecomposeTbTaskInput): string {
  const parts: string[] = [`Task instruction:\n${input.taskInstruction}`];
  if (input.environmentSnapshot !== undefined && input.environmentSnapshot.trim().length > 0) {
    parts.push(`Environment snapshot:\n${input.environmentSnapshot}`);
  }
  if (input.complexitySignals !== undefined && input.complexitySignals.length > 0) {
    parts.push(`Complexity signals: ${input.complexitySignals.join(", ")}`);
  }
  parts.push("Decide: single or society? Respond with JSON only.");
  return parts.join("\n\n");
}

function extractText(response: ModelResponse): string {
  const { content } = response;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join(" ");
  }
  return "";
}

/** Derived from {@link SUBTASK_ROLES} — never list the roles twice. */
const VALID_ROLES = new Set<SubtaskRole>(SUBTASK_ROLES);

// ---------------------------------------------------------------------------
// Objective similarity / dedupe guard
// ---------------------------------------------------------------------------

/** Jaccard token overlap from which two objectives read alike. Not a reason to leave a part out: see `dedupeSubtasksByObjective`. */
export const OBJECTIVE_DUPLICATE_THRESHOLD = 0.85;

/** Lowercase, strip punctuation, collapse whitespace. */
export function normalizeObjectiveText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

/**
 * Where a host's per-lane policy text begins inside a composed objective. The managed fan-out host
 * composes each child objective as "<authored goal>\nAuthorized scope: <scope>.\n<lane notice>" and
 * splits the authored part back off at this same marker (delegate-society-tool.ts).
 */
const HOST_POLICY_SUFFIX_MARKER = "\nAuthorized scope:";

/**
 * The AUTHORED part of an objective — the text whose author chose it, with any host-appended policy
 * suffix removed. PURE.
 *
 * Duplication is a property of authored work. The host suffix is identical on every lane of a plan
 * (under `read-only-lanes` the notice is one byte-identical 103-character constant), so counting it
 * as shared evidence pushes EVERY pair of lanes toward 1 in proportion to how short the authored
 * goals are. Measured 2026-09-11 on two genuinely different shard lanes: 0.778 on the authored goals
 * (below the threshold, correctly kept) and 0.931 once the host notice was appended (above it, so the
 * second lane was dropped and the whole admitted fan-out collapsed). The host's own boilerplate must
 * never be the reason two lanes look like one.
 */
export function authoredObjectiveText(objective: string): string {
  const suffixStart = objective.indexOf(HOST_POLICY_SUFFIX_MARKER);
  return suffixStart < 0 ? objective : objective.slice(0, suffixStart);
}

/**
 * Jaccard overlap of the token SETS of two objectives, in [0, 1].
 * 1 = identical wording, 0 = no shared token. PURE.
 */
export function objectiveSimilarity(a: string, b: string): number {
  const ta = new Set(normalizeObjectiveText(a).split(" ").filter((t) => t.length > 0));
  const tb = new Set(normalizeObjectiveText(b).split(" ").filter((t) => t.length > 0));
  if (ta.size === 0 && tb.size === 0) return 1;
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const token of ta) {
    if (tb.has(token)) shared++;
  }
  return shared / (ta.size + tb.size - shared);
}

/**
 * Leave out a later part that asks for the same work as an earlier one. Two
 * parts that are really the same must NEVER both be dispatched: that is the
 * shape of the "every member got the same subtask" failure. PURE + logged.
 *
 * Two parts are the same only when nothing tells them apart. A name, number,
 * sign, region, file, language or word that differs, in any script, makes two
 * parts, and so does another order of the words:
 *   - the whole objective is compared, a host's scope line included;
 *   - `owner`, `dependsOn` and the success criterion count too, so the same
 *     check before and after a repair is two parts. A criterion that says
 *     only that the part itself is done ("<id> is done") tells nothing apart.
 * What does not count: see `comparedText`. When in doubt a sign counts, for
 * dropping real work would be worse than the defect this guard exists to stop.
 * So parts that only read alike are kept: "Count the crates of dock A" and
 * "... of dock B" are two parts, however long the sentence is.
 *
 * Each part left out is reported to `onDiagnostic` in one plain sentence with
 * its text, its id and the id of the part that answers for both.
 */
export function dedupeSubtasksByObjective<
  T extends {
    readonly id: string;
    readonly objective: string;
    readonly successCriterion?: string;
    /** The member the part is for. The same work for another member is another part. */
    readonly owner?: unknown;
    /** The ids of the parts it waits for. */
    readonly dependsOn?: unknown;
  }
>(
  subtasks: readonly T[],
  onDiagnostic?: DecompositionDiagnosticSink
): T[] {
  const repeats = repeatedParts(subtasks, onDiagnostic);
  return subtasks.filter((_, place) => !repeats.has(place));
}

/** What {@link repeatedParts} compares: the text of a part, its criterion, the member it is for
 * and the parts it waits for. A caller's own lanes can hold anything under the last two names. */
interface ComparedPart {
  readonly id: string;
  /** The id the planner wrote, when another part has it too and this one got its own. */
  readonly writtenId?: string | undefined;
  readonly objective: string;
  readonly successCriterion?: string;
  readonly owner?: unknown;
  readonly dependsOn?: unknown;
}

/** Parse and validate model response text into a TbTaskDecomposition. Fail-closed. */
function parseDecompositionResponse(
  text: string,
  onDiagnostic?: DecompositionDiagnosticSink, team?: NamedTeamPlan
): TbTaskDecomposition {
  // Extract JSON from the response (model might wrap it in backticks)
  const jsonMatch = /\{(?<!\{[\s\S]*?\{)[\s\S]*\}/.exec(text);
  if (jsonMatch === null) {
    return { mode: "single" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    return { mode: "single" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { mode: "single" };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["mode"] === "single") {
    return { mode: "single" };
  }
  if (obj["mode"] !== "society") {
    return { mode: "single" };
  }

  const plannedRows = obj["subtasks"];
  if (!Array.isArray(plannedRows) || plannedRows.length === 0) {
    return { mode: "single" };
  }
  // No planned part is lost because the planner gave its id to another one too.
  const { rows: rawSubtasks, writtenIds } = rowsWithOwnIds(plannedRows as unknown[]);
  for (const [id, written] of writtenIds) {
    emitDiagnostic(onDiagnostic, {
      code: "child-id-repeated",
      message: `subtask id ${plainLine(written)} was already used; this part runs as ${plainLine(id)}`,
      subtaskId: id,
    });
  }

  const parsedSubtasks: OrderedSubtask[] = [];
  const seenIds = new Set<string>();
  /** The member each part is for, as the planner wrote it. */
  const owners = new Map<string, string>();
  /** Ids that appeared in the plan but were rejected — their dependents must not fail-close. */
  const rejectedIds = new Set<string>();

  for (const item of rawSubtasks) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      emitDiagnostic(onDiagnostic, {
        code: "child-rejected-malformed",
        message: "subtask entry is not an object; rejected",
      });
      continue;
    }
    const s = item as Record<string, unknown>;
    const id = typeof s["id"] === "string" && s["id"].length > 0 ? s["id"] : undefined;
    const objective = typeof s["objective"] === "string" && s["objective"].length > 0 ? s["objective"] : undefined;
    const rawRole = s["role"];
    const role = normalizeSubtaskRole(rawRole);
    const successCriterion = typeof s["successCriterion"] === "string" && s["successCriterion"].length > 0
      ? s["successCriterion"]
      : `${typeof s["id"] === "string" ? s["id"] : "subtask"} completed successfully`;
    const dependsOn = Array.isArray(s["dependsOn"])
      ? (s["dependsOn"] as unknown[]).filter((d): d is string => typeof d === "string")
      : [];

    if (id === undefined || objective === undefined) {
      emitDiagnostic(onDiagnostic, {
        code: "child-rejected-malformed",
        message: `subtask is missing a usable ${id === undefined ? "id" : "objective"}; rejected`,
        ...(id !== undefined ? { subtaskId: id } : {}),
      });
      if (id !== undefined) rejectedIds.add(id);
      continue;
    }
    if (role === undefined) {
      // A role we cannot map is ONE bad child — never a reason to throw the plan away.
      emitDiagnostic(onDiagnostic, {
        code: "child-rejected-unknown-role",
        message: `subtask ${id} has role ${JSON.stringify(rawRole)} which is not in [${SUBTASK_ROLES.join(", ")}] and has no known alias; child rejected`,
        subtaskId: id,
      });
      rejectedIds.add(id);
      continue;
    }
    if (typeof rawRole === "string" && rawRole !== role) {
      emitDiagnostic(onDiagnostic, {
        code: "role-normalized",
        message: `subtask ${id} role ${JSON.stringify(rawRole)} normalized to "${role}"`,
        subtaskId: id,
      });
    }
    seenIds.add(id);
    if (typeof s["owner"] === "string") owners.set(id, s["owner"].trim());
    parsedSubtasks.push({ id, objective, role, dependsOn, successCriterion });
  }

  if (parsedSubtasks.length === 0) {
    return { mode: "single" };
  }

  // The same work must never be dispatched twice. A part that waited for a repeat waits for the part that runs.
  const repeats = repeatedParts(parsedSubtasks.map((subtask) => ({
    ...subtask,
    owner: owners.get(subtask.id) ?? "",
    writtenId: writtenIds.get(subtask.id),
  })), onDiagnostic);
  const runsAs = new Map([...repeats].map(([place, first]) => [parsedSubtasks[place]!.id, first.id]));
  const deduped = parsedSubtasks.filter((subtask) => !runsAs.has(subtask.id));
  for (const [repeat, first] of runsAs) team?.repeats.set(repeat, first);

  // Validate dependency references. A dep on a REJECTED child is dropped (that
  // child is gone, not unknowable); a dep on an id that was never in the plan at
  // all is still a structurally broken plan → fail-closed.
  const subtasks: OrderedSubtask[] = [];
  for (const subtask of deduped) {
    const resolvedDeps: string[] = [];
    for (const planned of subtask.dependsOn) {
      const dep = runsAs.get(planned) ?? planned;
      if (seenIds.has(dep)) {
        if (!resolvedDeps.includes(dep)) resolvedDeps.push(dep);
        continue;
      }
      if (rejectedIds.has(dep)) {
        emitDiagnostic(onDiagnostic, {
          code: "dependency-dropped",
          message: `subtask ${subtask.id} depended on rejected subtask ${dep}; dependency dropped`,
          subtaskId: subtask.id,
        });
        continue;
      }
      return { mode: "single" };
    }
    subtasks.push({ ...subtask, dependsOn: resolvedDeps });
  }

  // Detect dependency cycles (including self-dependencies) so cyclic plans fall back cleanly
  // to runtime fallback lanes just like plans with unknown dependencies.
  {
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const s of subtasks) {
      inDegree.set(s.id, s.dependsOn.length);
      for (const dep of s.dependsOn) {
        if (dep === s.id) return { mode: "single" };
        const list = dependents.get(dep) ?? [];
        list.push(s.id);
        dependents.set(dep, list);
      }
    }
    const queue: string[] = [];
    for (const [id, deg] of inDegree) {
      if (deg === 0) queue.push(id);
    }
    let visited = 0;
    while (queue.length > 0) {
      const id = queue.shift()!;
      visited += 1;
      for (const next of dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(next) ?? 1) - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) queue.push(next);
      }
    }
    if (visited < subtasks.length) {
      return { mode: "single" };
    }
  }

  const rationale = typeof obj["rationale"] === "string" && obj["rationale"].length > 0
    ? obj["rationale"]
    : `Task decomposed into ${subtasks.length} subtasks.`;

  return { mode: "society", subtasks, rationale };
}

const FORCED_DECOMPOSITION_START = "OMEGA_SOCIETY_DECOMPOSITION_JSON:";
const FORCED_DECOMPOSITION_END = "END_OMEGA_SOCIETY_DECOMPOSITION_JSON";

function forcedDecompositionFromInstruction(instruction: string): TbTaskDecomposition | undefined {
  const start = instruction.indexOf(FORCED_DECOMPOSITION_START);
  if (start < 0) return undefined;
  const jsonStart = start + FORCED_DECOMPOSITION_START.length;
  const end = instruction.indexOf(FORCED_DECOMPOSITION_END, jsonStart);
  if (end < 0) return undefined;
  const jsonText = instruction.slice(jsonStart, end).trim();
  const parsed = parseDecompositionResponse(jsonText);
  if (parsed.mode === "society" && parsed.subtasks.length > 1) return parsed;
  return undefined;
}

// ---------------------------------------------------------------------------
// Core exported function
// ---------------------------------------------------------------------------

/**
 * Decide whether to run this TB task as a single agent or decompose it into
 * an ordered society of specialized worker agents.
 *
 * Strategy:
 * 1. Fast heuristic: if the task looks clearly atomic → return single (no model call).
 * 2. Model call: ask the injected model for a structured decomposition decision.
 * 3. Parse + validate the response; any parse/model error → single (fail-closed).
 * 4. Sanity: if the model returned a society with fewer than `minimumSubtasks` (default 2) subtasks → single,
 *    reported as `plan-too-small`.
 *
 * Default-OFF: no real model is called unless `input.model` is provided.
 */
export async function decomposeTbTask(input: DecomposeTbTaskInput): Promise<TbTaskDecomposition> {
  const forced = input.refuseInstructionDecomposition === true
    ? undefined
    : forcedDecompositionFromInstruction(input.taskInstruction);
  if (forced !== undefined) return forced;

  const signals = input.complexitySignals ?? [];

  // Fast path: heuristic says atomic → skip model call entirely.
  // Skipped when the caller already decided this is society work: the heuristic
  // then only reads the caller's own wrapper text, so it is not evidence.
  if (input.preferDecomposition !== true && !looksMultiStep(input.taskInstruction, signals)) {
    return { mode: "single" };
  }

  // No model injected → fail-closed (don't call anything).
  if (input.model === undefined) {
    return { mode: "single" };
  }

  const prompt = buildDecompositionPrompt(input);
  const instructions = decompositionSystemPrompt(input.preferDecomposition === true);
  const request: ModelRequest = {
    agent: {
      id: "tb-decomposition-planner",
      name: "TB Decomposition Planner",
      instructions,
      model: input.model.id,
    },
    // This path calls the provider directly, without the runtime that normally projects agent
    // instructions into system messages. Providers serialize messages, not AgentSpec metadata.
    messages: [{ role: "system", content: instructions }, { role: "user", content: prompt }],
    tools: [],
    modalities: ["text"],
  };

  let responseText: string;
  try {
    const response = await generateViaStream(input.model, request, { stream: spendBudgetLedgerForProvider(input.model) === undefined });
    responseText = extractText(response);
  } catch (error) { notePlannerCallFailure(input.onDiagnostic, error);
    // Model error → fail-closed.
    return { mode: "single" };
  }

  if (responseText.trim().length === 0) {
    return { mode: "single" };
  }

  let rejectedChildren = 0;
  const decomposition = parseDecompositionResponse(responseText, (diagnostic) => {
    if (diagnostic.code.startsWith("child-rejected-")) rejectedChildren += 1;
    emitDiagnostic(input.onDiagnostic, diagnostic);
  }, namedTeamPlanOf(input));

  // A plan smaller than the caller's minimum (by default one subtask, which has no benefit over a single
  // agent) is treated as single, and the diagnostic says why. Without it, runSociety's caller sees its plan
  // replaced (or, when fixed, refused) with no reason given.
  const minimumSubtasks = typeof input.minimumSubtasks === "number" && Number.isFinite(input.minimumSubtasks)
    ? Math.max(1, Math.floor(input.minimumSubtasks))
    : 2;
  if (decomposition.mode === "society" && decomposition.subtasks.length < minimumSubtasks) {
    const count = decomposition.subtasks.length;
    const only = decomposition.subtasks[0];
    const rejected = rejectedChildren === 0 ? "" : ` after ${rejectedChildren} ${rejectedChildren === 1 ? "was" : "were"} rejected`;
    const had = count === 0 ? "no subtask" : count === 1 ? `1 subtask (${only!.id})` : `${count} subtasks`;
    emitDiagnostic(input.onDiagnostic, {
      code: "plan-too-small",
      message: `plan had ${had}${rejected}; a society plan needs ${minimumSubtasks} or more`,
      ...(count === 1 ? { subtaskId: only!.id } : {}),
    });
    return { mode: "single" };
  }

  return decomposition;
}

// ---------------------------------------------------------------------------
// Wave computation (topological sort helper)
// ---------------------------------------------------------------------------

/**
 * Compute execution waves from the subtask dependency graph.
 * Wave 0 = subtasks with no dependencies.
 * Wave N = subtasks whose ALL dependencies appear in waves 0..N-1.
 * Returns a list of waves, each wave is a list of subtask ids.
 */
function computeWaves(subtasks: readonly OrderedSubtask[]): readonly (readonly string[])[] {
  const completed = new Set<string>();
  const remaining = [...subtasks];
  const waves: string[][] = [];

  while (remaining.length > 0) {
    const wave: string[] = [];
    const nextRemaining: OrderedSubtask[] = [];
    for (const subtask of remaining) {
      const ready = subtask.dependsOn.every((dep) => completed.has(dep));
      if (ready) {
        wave.push(subtask.id);
      } else {
        nextRemaining.push(subtask);
      }
    }
    if (wave.length === 0) {
      // Cycle or unresolvable dependency — push all remaining as one wave.
      waves.push(remaining.map((s) => s.id));
      break;
    }
    for (const id of wave) {
      completed.add(id);
    }
    waves.push(wave);
    remaining.splice(0, remaining.length, ...nextRemaining);
  }

  return waves;
}

// ---------------------------------------------------------------------------
// Dispatch plan builder
// ---------------------------------------------------------------------------

/**
 * Build a `TbSocietyDispatchPlan` from a society decomposition by composing
 * `createAgentOrchestrationPlan` from agent-orchestration.ts.
 *
 * Each subtask becomes one work item in the orchestration plan. The plan uses
 * a dedicated "code-worker" participant per subtask (mirroring the TB bridge
 * pattern of one worker agent per work item).
 *
 * The bridge can then:
 *   1. Walk `plan.waves` to know which subtasks can run in parallel per wave.
 *   2. Use `plan.orchestrationPlan` to get the full delegate/commit/receipt machinery.
 *   3. After each wave, emit progress events via `createAgentOrchestrationProgressEvents`.
 */
export function planSocietyDispatch(decomposition: TbTaskDecompositionSociety): TbSocietyDispatchPlan {
  const { subtasks, rationale } = decomposition;
  const COORDINATOR_ID = "agent:tb-coordinator";

  // One participant per subtask worker + the coordinator.
  const participants: AgentOrchestrationParticipantInput[] = [
    {
      endpoint: { id: COORDINATOR_ID, kind: "agent", agentId: "tb-coordinator", name: "TB Coordinator" },
      role: "integrator",
      required: true,
    } as AgentOrchestrationParticipantInput,
    ...subtasks.map((subtask) => ({
      endpoint: {
        id: `agent:${subtask.id}`,
        kind: "agent" as const,
        agentId: subtask.id,
        name: `${subtask.role}-worker (${subtask.id})`,
      },
      role: "owner" as const,
      required: true,
    } as AgentOrchestrationParticipantInput)),
  ];

  // Build work items, preserving dependency graph from the decomposition.
  const workItems: AgentOrchestrationWorkItemInput[] = subtasks.map((subtask) => ({
    id: subtask.id,
    title: `[${subtask.role}] ${subtask.id}`,
    objective: subtask.objective,
    ownerId: `agent:${subtask.id}`,
    dependsOn: [...subtask.dependsOn],
    successCriteria: [subtask.successCriterion],
    expectedEvidence: [`evidence:${subtask.id}`],
    priority: "normal" as const,
    metadata: {
      role: subtask.role,
      protocol: OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL,
    } as JsonObject,
  }));

  const planInput: CreateAgentOrchestrationPlanInput = {
    objective: rationale,
    initiator: { id: COORDINATOR_ID, kind: "agent", agentId: "tb-coordinator", name: "TB Coordinator" },
    participants,
    workItems,
    mergeStrategy: "owner_integrates",
    learningLoop: {
      mode: "off",
    },
    metadata: {
      protocol: OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL,
      subtaskCount: subtasks.length,
    } as JsonObject,
  };

  const orchestrationPlan = createAgentOrchestrationPlan(planInput);
  const waves = computeWaves(subtasks);

  return {
    protocol: OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL,
    decomposition,
    orchestrationPlan,
    waves,
  };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
import { notePlannerCallFailure } from "./planner-call-failure.js";

/** A planner's text on one line, without control characters and direction marks: a host may print it to a terminal. */
function plainLine(text: string): string {
  return text.replace(/[\s\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu, " ").trim();
}

/** What a criterion says after the part's own id when it says nothing about the work, as this parser's own default "completed successfully". */
const SAYS_ONLY_DONE = /^(?:is |has been )?(?:done|complete|completed|finished)(?: successfully)?!?$/;

/** The place in the list of each part that repeats an earlier one, with the part that answers for both. See {@link dedupeSubtasksByObjective}. */
function repeatedParts<T extends ComparedPart>(parts: readonly T[], onDiagnostic?: DecompositionDiagnosticSink): Map<number, T> {
  const firstByKey = new Map<string, T>();
  const runsAs = new Map<string, string>();
  const repeats = new Map<number, T>();
  for (const [place, part] of parts.entries()) {
    // "part-2 is done" says no more than "part-1 is done". In a longer criterion the id can be the name of the work, so it counts.
    const written = comparedText(String(part.successCriterion ?? ""));
    const saysOnlyDone = [part.id, part.writtenId ?? part.id].some((planned) => {
      const id = `${comparedText(String(planned))} `;
      return written.startsWith(id) && SAYS_ONLY_DONE.test(written.slice(id.length));
    });
    const criterion = saysOnlyDone ? "" : written;
    const waitsFor = [...new Set([part.dependsOn ?? []].flat().map((id) => runsAs.get(textOfAny(id)) ?? textOfAny(id)))].sort();
    const key = JSON.stringify([comparedText(part.objective), criterion, textOfAny(part.owner ?? ""), waitsFor]);
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, part);
      continue;
    }
    repeats.set(place, first);
    runsAs.set(String(part.id), String(first.id));
    const objective = plainLine(authoredObjectiveText(part.objective).slice(0, 400));
    emitDiagnostic(onDiagnostic, {
      code: "child-rejected-duplicate-objective",
      message: `"${objective}" (${plainLine(String(part.id))}) was left out: it asks for the same work as ${plainLine(String(first.id))}, which runs for both`,
      subtaskId: part.id,
    });
  }
  return repeats;
}

/** "listing," and "(listing)!!" without the mark. "n!", "save?", "..", "C++." and a lone ":" stay as they are. */
const CLOSING_MARK = /(?<=[\p{L}\p{M}\p{N})"'`”’»])[.,;:…。、،؛।]$|(?<=[\p{L}\p{M}]{2}[)"'`”’»]?)!{2,}$/u;
const BOLD = /(?<![^\s(])\*\*(?=[\p{L}\p{N}])([^*]+)(?<=\S)\*\*(?=[\s.,;:?!)…]|$)/gu;
const QUOTES = new Map([['"', '"'], ["'", "'"], ["`", "`"], ["“", "”"], ["‘", "’"], ["«", "»"]]);

/**
 * A text with only what tells it from another, in any script. Gone are case, spacing, bold, and at the edges of a word
 * its closing mark, the quotes round it and the brackets round letters; "front-end" is "front end". Every other sign
 * stays, also when it is the whole word: A is not A-, -v is not v, "?" is not "!", 5' is not 5" and (500) is not 500.
 */
function comparedText(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u200E\u200F\u2060]/g, "")
    .replace(BOLD, "$1")
    .split(/[\s\u200B\u200C]+/u)
    .map((written) => {
      const word = written.replace(CLOSING_MARK, "");
      const inside = word.slice(1, -1);
      const wrapped = QUOTES.get(word.charAt(0)) === word.slice(1).slice(-1)
        ? /\p{L}/u.test(inside)
        : word.startsWith("(") && word.endsWith(")") && /^[\p{L}\p{M}]{2,}$/u.test(inside);
      const bare = wrapped ? inside : word;
      return /^[\p{L}\p{M}]{2,}(?:[-\u2010\u2011][\p{L}\p{M}]{2,})+$/u.test(bare) ? bare.replace(/[-\u2010\u2011]/g, " ") : bare;
    })
    .filter((word) => word.length > 0)
    .join(" ");
}

/** Any value as a text to compare: an object as its JSON, for String() makes all objects alike and throws on one without a prototype. */
function textOfAny(value: unknown): string {
  if (typeof value !== "object" || value === null) return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * A plan's rows, each with an id that no other row has: the second "subtask-1" becomes "subtask-1-2". `writtenIds` holds
 * the new ids with the one the planner wrote.
 *
 * A row that waits for an id with several parts waits for each of them that stands before it, else for the first. In a
 * plan where a part waits for a later one it waits for the first only, as more could close a circle.
 */
export function rowsWithOwnIds(rows: readonly unknown[]): {
  readonly rows: readonly unknown[];
  readonly writtenIds: ReadonlyMap<string, string>;
} {
  const idOf = (row: unknown): string => {
    const id = typeof row === "object" && row !== null ? (row as { readonly id?: unknown }).id : undefined;
    return typeof id === "string" ? id : "";
  };
  const writtenIds = new Map<string, string>();
  const placesOf = new Map<string, number[]>();
  for (const [place, row] of rows.entries()) {
    const id = idOf(row);
    if (id === "") continue;
    const places = placesOf.get(id);
    if (places === undefined) placesOf.set(id, [place]);
    else places.push(place);
  }
  if ([...placesOf.values()].every((places) => places.length === 1)) return { rows, writtenIds };
  const taken = new Set(placesOf.keys());
  const ownIds = rows.map(idOf);
  for (const [id, places] of placesOf) {
    let count = 1;
    for (const place of places.slice(1)) {
      do count += 1; while (taken.has(`${id}-${count}`));
      ownIds[place] = `${id}-${count}`;
      taken.add(ownIds[place]);
      writtenIds.set(ownIds[place], id);
    }
  }
  const waitsFor = (row: unknown): unknown[] => {
    const dependsOn = typeof row === "object" && row !== null ? (row as { readonly dependsOn?: unknown }).dependsOn : undefined;
    return Array.isArray(dependsOn) ? dependsOn : [];
  };
  const inOrder = rows.every((row, place) => waitsFor(row).every((id) => (placesOf.get(textOfAny(id))?.[0] ?? -1) < place));
  return {
    writtenIds,
    rows: rows.map((row, place) => {
      if (ownIds[place] === "") return row;
      const dependsOn = waitsFor(row).flatMap((id) => {
        const places = typeof id === "string" ? placesOf.get(id) ?? [] : [];
        return places.length < 2 || !inOrder ? [id] : places.filter((other) => other < place).map((other) => ownIds[other]);
      });
      return { ...(row as object), id: ownIds[place], ...(dependsOn.length > 0 ? { dependsOn } : {}) };
    }),
  };
}

// Declared here, after the rest of the module, so the line numbers above are unchanged.
import { namedTeamPlanOf, type NamedTeamPlan } from "./named-team-plan.js";
