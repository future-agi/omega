/**
 * Roles from the goal (EMG-01).
 *
 * A society given no roles used to run a fixed researcher / implementer / critic set whatever the goal asked
 * for, and the bidder only bound people to those three seats: a goal that asks for a CTO memo got no writer
 * seat, and a roster's only writer sat idle. Here, when no roles are given and a model is available, ONE
 * bounded model call proposes the roles the goal needs, usually 2 to 5 (name, description, required), and the
 * society's bidder then binds the roster to those roles. Without a model, or when that call fails or its reply
 * holds too few usable roles, the fixed set is used and the reason is recorded, so a caller can always tell
 * which happened (`SocietyFormationRecord.source`). `runSociety` also forms the fixed set when the roster cannot
 * fill the proposed roles (a required role no candidate's bid reaches `roleMinimumFitScore`, or every bid for it
 * fails). Each role gets one member: `runSociety` forms its society before it plans, and a second member of a role
 * is seated only for a plan with parallel subtasks for that role (`formSociety`'s `seatEveryFitCandidate`), so it
 * seats none.
 *
 * The same call, asked for exactly one role, names the specialist a struggling society tree grows
 * (society-tree.ts).
 *
 * @module society-goal-roles
 */

import { oneLine, type SocietyRole } from "./society-emergence.js";
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/**
 * The fixed role set a society uses when no roles are given and no model can propose any, or when the
 * proposal fails: researcher, implementer and critic, all required.
 */
export const FIXED_SOCIETY_ROLES: readonly SocietyRole[] = Object.freeze([
  Object.freeze({ name: "researcher", description: "Gathers information and explores the problem space", required: true }),
  Object.freeze({ name: "implementer", description: "Implements the solution based on research", required: true }),
  Object.freeze({ name: "critic", description: "Reviews and critiques the implementation for correctness", required: true }),
]);

/** The fewest roles a goal proposal must hold to be used. */
export const MIN_GOAL_ROLES = 2;
/** The most roles a goal usually needs, as the proposal call is told; a reply with more keeps them all unless `maxRoles` is set. */
export const MAX_GOAL_ROLES = 5;
/** How long the one role-proposal call may take before the fixed set is used instead. */
export const DEFAULT_ROLE_PROPOSAL_TIMEOUT_MS = 60_000;

const MAX_ROLE_NAME_CHARS = 64;
const MAX_ROLE_DESCRIPTION_CHARS = 400;
const MAX_TIMER_MS = 2_147_483_647;

/** Where a society's roles came from: proposed from the goal, the fixed set, or given by the caller. */
export type SocietyRoleSource = "goal" | "fixed" | "caller";

/** How a society's roles were chosen. On `SocietyRunResult.formation`. */
export interface SocietyFormationRecord {
  /**
   * `goal`: one model call proposed the roles from the goal. `fixed`: the fixed researcher / implementer / critic
   * set (no model, `roleSource: "fixed"`, the proposal failed, or the roster could not fill the proposed roles;
   * `fallbackReason` says which). `caller`: the caller's `roles`.
   */
  readonly source: SocietyRoleSource;
  /** The roles the roster was bid against, in order, including any `specialistRoles`. */
  readonly roles: readonly SocietyRole[];
  /** The id of the model that proposed the roles (source `goal` only). */
  readonly proposedBy?: string;
  /** Why the fixed set was used (source `fixed` only). */
  readonly fallbackReason?: string;
  /** Roles the proposal returned beyond the caller's `maxRoles`, which were not used. */
  readonly droppedRoleCount?: number;
  /** Names of the standing specialist roles added from `specialistRoles` (admitted specialists of a tree). */
  readonly specialistRoleNames?: readonly string[];
}

/** Input to {@link proposeSocietyRoles}. */
export interface ProposeSocietyRolesInput {
  /** The goal the roles are for. */
  readonly goal: string;
  /** The model that proposes them. One call is made. */
  readonly provider: ModelProvider;
  /** The goal's success criteria, shown to the model when given. */
  readonly successCriteria?: readonly string[];
  /** Extra context shown to the model, such as the work a team left unmet. */
  readonly context?: string;
  /** Fewest usable roles the reply must hold. Default {@link MIN_GOAL_ROLES}; any whole number of at least 1. */
  readonly minRoles?: number;
  /** Most roles used; extra ones are dropped and counted. Unset (or Infinity), every proposed role is used. */
  readonly maxRoles?: number;
  /** Milliseconds the call may take. Default {@link DEFAULT_ROLE_PROPOSAL_TIMEOUT_MS}; 1 to 2147483647. */
  readonly timeoutMs?: number;
  /** Cancels the call. */
  readonly signal?: AbortSignal;
}

/** What {@link proposeSocietyRoles} returns: the roles, or why there are none. */
export type ProposeSocietyRolesResult =
  | { readonly ok: true; readonly roles: readonly SocietyRole[]; readonly droppedRoleCount: number }
  | { readonly ok: false; readonly reason: string };

function boundedCount(value: number | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`proposeSocietyRoles ${label} must be a whole number ${max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `from ${min} to ${max}`}, got ${String(value)}.`);
  }
  return value;
}

function responseText(response: ModelResponse): string {
  const { content } = response;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text?: unknown }).text ?? "") : "")).join("");
  }
  return "";
}

function rolePrompt(input: ProposeSocietyRolesInput, minRoles: number, maxRoles: number): { system: string; user: string } {
  const count = minRoles === maxRoles ? `exactly ${minRoles}` : Number.isFinite(maxRoles) ? `between ${minRoles} and ${maxRoles}` : `at least ${minRoles}`;
  const system = [
    "You design the team for one goal. Propose the roles the goal needs: each role is a distinct kind of work one",
    "member does for this goal, named in plain words (for example \"data engineer\" or \"technical writer\"), with one",
    `sentence saying what that member does for THIS goal. Propose ${count} role${maxRoles === 1 ? "" : "s"}${Number.isFinite(maxRoles) ? "" : ` (most goals need no more than ${Math.max(minRoles, MAX_GOAL_ROLES)}; name every role the goal asks for)`}. Mark a role`,
    "required unless the goal can be met without it. Name roles, never people.",
    'Respond ONLY with JSON: {"roles":[{"name":"<role>","description":"<what this member does for the goal>","required":true}]}',
  ].join("\n");
  const user = [
    `GOAL: ${oneLine(input.goal)}`,
    ...(input.successCriteria !== undefined && input.successCriteria.length > 0
      ? [`SUCCESS CRITERIA: ${input.successCriteria.map((criterion) => oneLine(criterion)).join("; ")}`]
      : []),
    ...(input.context !== undefined && input.context.trim().length > 0 ? ["", input.context.trim()] : []),
  ].join("\n");
  return { system, user };
}

/**
 * Read the roles out of a proposal reply: a JSON object with a `roles` array, tolerant of prose or code fences
 * around it. A role needs a non-empty `name` (at most 64 characters on one line) and `description` (at most 400);
 * `required` defaults to `true`. A repeated name (case-insensitive) is kept once.
 */
export function parseProposedRoles(text: string): SocietyRole[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  const rows = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { roles?: unknown }).roles)
    ? (parsed as { roles: unknown[] }).roles
    : [];
  const roles: SocietyRole[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as { name?: unknown; description?: unknown; required?: unknown };
    const name = typeof r.name === "string" ? oneLine(r.name) : "";
    const description = typeof r.description === "string" ? oneLine(r.description) : "";
    if (name.length === 0 || name.length > MAX_ROLE_NAME_CHARS || description.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    roles.push({
      name,
      description: description.length > MAX_ROLE_DESCRIPTION_CHARS ? `${textStart(description, MAX_ROLE_DESCRIPTION_CHARS - 3)}...` : description,
      required: r.required !== false,
    });
  }
  return roles;
}

async function generateBounded(provider: ModelProvider, request: ModelRequest, ms: number): Promise<ModelResponse> {
  // The time the call waits for its budget is not the call's: a proposal that waited its turn is not late.
  return withinWorkTime(
    ms,
    async () =>
      generateViaStream(provider, request, {
        stream: spendBudgetLedgerForProvider(provider) === undefined,
      }),
    () => new Error(`the role proposal timed out after ${ms} ms`),
  );
}

/**
 * Ask a model, in one call, for the roles a goal needs.
 *
 * @returns `{ ok: true, roles }` with between `minRoles` and `maxRoles` roles, or `{ ok: false, reason }` when the
 * call fails, times out or its reply holds fewer than `minRoles` usable roles. Never throws for a model failure;
 * rethrows when `signal` is aborted.
 * @throws RangeError - When `minRoles`, `maxRoles` or `timeoutMs` is out of range.
 */
export async function proposeSocietyRoles(input: ProposeSocietyRolesInput): Promise<ProposeSocietyRolesResult> {
  const minRoles = boundedCount(input.minRoles, MIN_GOAL_ROLES, 1, Number.MAX_SAFE_INTEGER, "minRoles");
  const maxRoles = input.maxRoles === Number.POSITIVE_INFINITY ? input.maxRoles : boundedCount(input.maxRoles, Number.POSITIVE_INFINITY, minRoles, Number.MAX_SAFE_INTEGER, "maxRoles");
  const timeoutMs = boundedCount(input.timeoutMs, DEFAULT_ROLE_PROPOSAL_TIMEOUT_MS, 1, MAX_TIMER_MS, "timeoutMs");
  const { system, user } = rolePrompt(input, minRoles, maxRoles);
  const request: ModelRequest = {
    agent: { id: "society-role-proposer", name: "Society Role Proposer", instructions: system, model: input.provider.id },
    messages: [{ role: "system", content: system }, { role: "user", content: user }] as Message[],
    tools: [],
    modalities: ["text"],
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  };
  let text: string;
  try {
    text = responseText(await generateBounded(input.provider, request, timeoutMs));
  } catch (error) {
    if (input.signal?.aborted === true) throw error;
    return { ok: false, reason: `the role proposal call failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const roles = parseProposedRoles(text);
  if (roles.length < minRoles) {
    return {
      ok: false,
      reason: `the role proposal reply held ${roles.length} usable role${roles.length === 1 ? "" : "s"}; at least ${minRoles} ${minRoles === 1 ? "is" : "are"} needed`,
    };
  }
  return { ok: true, roles: roles.slice(0, maxRoles), droppedRoleCount: Math.max(0, roles.length - maxRoles) };
}

/** Input to {@link resolveSocietyRoles}. */
export interface ResolveSocietyRolesInput {
  readonly goal: string;
  /** The caller's roles. When given, they are used as they are (source `caller`) and no model is called. */
  readonly roles?: readonly SocietyRole[];
  /** `"fixed"` uses the fixed set without asking a model. Default `"goal"`. */
  readonly roleSource?: "goal" | "fixed";
  /** The model that proposes roles. Absent: the fixed set (source `fixed`). */
  readonly model?: ModelProvider;
  /** Why there is no model, recorded as the fallback reason when `model` is absent. */
  readonly noModelReason?: string;
  /** The fallback reason recorded for `roleSource: "fixed"`. Default `roleSource is "fixed"`. */
  readonly fixedReason?: string;
  readonly successCriteria?: readonly string[];
  /** Extra context for the proposal, such as what the members can do. */
  readonly context?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Why a scripted plan keeps the fixed roles: a `createMockDecompositionProvider` plan names each lane's kind
 * (`explore`, `review`, ...), which the fixed roles match and roles proposed from the goal would not.
 */
export const SCRIPTED_PLAN_ROLE_REASON =
  "the plan is scripted (createMockDecompositionProvider): its lanes name their own kinds, which the fixed roles match";

/** The proposal context `runSociety` adds when its members are models with no tools. */
export const NO_TOOLS_ROLE_CONTEXT =
  "The members are language models with NO tools: they cannot run code, commands, queries or benchmarks. " +
  "Propose roles for work they can do by reasoning, analysis of what is known, and writing. Never propose a role " +
  "whose work needs something run, measured, installed or deployed (such as a benchmark runner): no member could fill it.";

/**
 * Decide a society's roles: the caller's, else proposed from the goal by `model` (one call), else the fixed set.
 * Never throws for a model failure: the fixed set is used and `fallbackReason` says why.
 */
export async function resolveSocietyRoles(input: ResolveSocietyRolesInput): Promise<SocietyFormationRecord> {
  if (input.roles !== undefined) return { source: "caller", roles: input.roles };
  if (input.roleSource === "fixed") {
    return { source: "fixed", roles: FIXED_SOCIETY_ROLES, fallbackReason: input.fixedReason ?? "roleSource is \"fixed\"" };
  }
  if (input.roleSource !== undefined && input.roleSource !== "goal") {
    throw new RangeError(`roleSource must be "goal" or "fixed", got ${JSON.stringify(input.roleSource)}.`);
  }
  if (input.model === undefined) {
    return {
      source: "fixed",
      roles: FIXED_SOCIETY_ROLES,
      fallbackReason: input.noModelReason ?? "no model is available to propose roles from the goal",
    };
  }
  const proposal = await proposeSocietyRoles({
    goal: input.goal,
    provider: input.model,
    ...(input.successCriteria !== undefined ? { successCriteria: input.successCriteria } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
  if (!proposal.ok) return { source: "fixed", roles: FIXED_SOCIETY_ROLES, fallbackReason: proposal.reason };
  return {
    source: "goal",
    roles: proposal.roles,
    proposedBy: input.model.id,
    ...(proposal.droppedRoleCount > 0 ? { droppedRoleCount: proposal.droppedRoleCount } : {}),
  };
}

/**
 * Append standing specialist roles (for example a tree's admitted specialists) after the formed roles, each
 * optional and each name used once: a role whose name (case-insensitive) is already present is not added again.
 */
export function withSpecialistRoles(
  formation: SocietyFormationRecord,
  specialistRoles: readonly SocietyRole[] | undefined,
): SocietyFormationRecord {
  if (specialistRoles === undefined || specialistRoles.length === 0) return formation;
  const names = new Set(formation.roles.map((role) => role.name.toLowerCase()));
  const added: SocietyRole[] = [];
  for (const role of specialistRoles) {
    const key = role.name.toLowerCase();
    if (names.has(key)) continue;
    names.add(key);
    added.push({ name: role.name, description: role.description, required: false });
  }
  if (added.length === 0) return formation;
  return { ...formation, roles: [...formation.roles, ...added], specialistRoleNames: added.map((role) => role.name) };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
import { textStart } from "./society-text-cut.js";
import { withinWorkTime } from "./spend-queue.js";
