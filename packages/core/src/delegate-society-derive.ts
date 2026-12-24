/**
 * delegate-society-derive — omega-delegate-society/v0
 *
 * Pure derivation helpers for the `delegate_to_society` tool: map the caller's
 * role roster and free-text task onto the engine's input shapes, and flatten a
 * finished NodeResult tree into per-member completion records. No engine calls,
 * no side effects — extracted from delegate-society-tool.ts to keep that module
 * one-concern (orchestration only).
 *
 * @module delegate-society-derive
 */

import type { NodeResult } from "./society-tree.js";
import type { SocietyCandidate, SocietyRole } from "./society-emergence.js";
import type { SOCIETY_FAILURE_ARTIFACT_MARKERS } from "./society-runtime.js";
import type { JsonObject } from "./types.js";

/**
 * Derive a candidate roster from the role list. Each role becomes one
 * SocietyCandidate. No padding or synthetic fan-out is added: recursion occurs
 * only when the caller's real roster exceeds the engine's span of control.
 */
export function deriveCandidates(roles: readonly string[]): SocietyCandidate[] {
  return roles.map((role, i) => ({
    id: `candidate-${i}-${role}`,
    name: `${role.charAt(0).toUpperCase()}${role.slice(1)}`,
    capabilities: `${role} — research implement review coordinate`,
  }));
}

/**
 * Derive a candidate roster from roles that carry descriptions (roles proposed from the task): one candidate
 * per role, whose capability statement is the role's name and description, so each bids best for its own role.
 */
export function deriveCandidatesForRoles(roles: readonly SocietyRole[]): SocietyCandidate[] {
  return roles.map((role, i) => {
    const slug = role.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "role";
    return {
      id: `candidate-${i}-${slug}`,
      name: `${role.name.charAt(0).toUpperCase()}${role.name.slice(1)}`,
      capabilities: `${role.name}: ${role.description}`,
    };
  });
}

/** Build success criteria from a free-text task (first salient tokens). */
export function deriveSuccessCriteria(task: string): string[] {
  const tokens = task
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9-]/g, ""))
    .filter((t) => t.length >= 3);
  const unique = [...new Set(tokens)].slice(0, 3);
  return unique.length > 0 ? unique : ["task-complete"];
}

/** A lane that produced a completed member result, with the objective the runtime dispatched it with. */
export interface ExecutedLane {
  readonly societyId: string;
  readonly subtaskId: string;
  /** The dispatched objective, or undefined when the run recorded no lane under this id. */
  readonly objective: string | undefined;
}

/**
 * The lanes that COMPLETED, each paired with the work it actually carried. A lane whose member
 * failed (status "failed" in {@link completedMemberResults}) did not complete and is not listed.
 *
 * A completed member result names its lane by id, and an id is only a name: the runtime's own
 * fallback lanes are called `subtask-1`, `subtask-2` (society-runtime.ts), and nothing stops a plan
 * elsewhere from using those same strings. Pairing each completed lane with the objective the runtime
 * dispatched under that id — `SocietyRunResult.dispatchedSubtasks`, recorded after parsing, dedupe and
 * any fallback substitution — lets a caller correlate its plan against the run by the work rather than
 * by the name. A lane the run did not record resolves to `undefined`, never to a guess.
 */
export function executedLanes(root: NodeResult): ExecutedLane[] {
  const objectiveByLane = dispatchedObjectives(root);

  return completedMemberResults(root).filter((member) => member["status"] === "succeeded").map((member): ExecutedLane => {
    const societyId = typeof member["societyId"] === "string" ? member["societyId"] : "";
    const subtaskId = typeof member["subtaskId"] === "string" ? member["subtaskId"] : "";
    return {
      societyId,
      subtaskId,
      objective: objectiveByLane.get(`${societyId}\0${subtaskId}`),
    };
  });
}

/**
 * The artifact prefixes the society runtime writes when a member's work THREW: `worker-error:` (the
 * member's model call failed, e.g. a rate limit) and `executor-error:` (the host's worker executor
 * failed). They are the two {@link SOCIETY_FAILURE_ARTIFACT_MARKERS} that society-runtime's
 * `classifyArtifact` classifies as state "failed". Format: `<marker><subtaskId>:<memberId>:<message>`.
 */
const FAILED_MEMBER_ARTIFACT_MARKERS = [
  "worker-error:",
  "executor-error:",
] as const satisfies readonly (typeof SOCIETY_FAILURE_ARTIFACT_MARKERS)[number][];

/** The error message a failed member's artifact carries, or undefined when the artifact is not a failure. */
function memberFailure(content: unknown, subtaskId: string, memberId: string): string | undefined {
  if (typeof content !== "string") return undefined;
  const marker = FAILED_MEMBER_ARTIFACT_MARKERS.find((prefix) => content.startsWith(prefix));
  if (marker === undefined) return undefined;
  const header = `${marker}${subtaskId}:${memberId}:`;
  const message = content.startsWith(header)
    ? content.slice(header.length)
    : content.slice(marker.length).split(":").slice(2).join(":");
  return message.trim().length > 0 ? message.trim() : "the member's work failed before producing an artifact";
}

/**
 * Flatten the finished tree into one record per (member, subtask) response.
 *
 * A member whose work threw still sends a response (its artifact is the runtime's failure marker), so
 * it is listed with status "failed" and the error it reported, never as "succeeded". Every other
 * response is "succeeded".
 */
export function completedMemberResults(root: NodeResult): JsonObject[] {
  const results = new Map<string, JsonObject>();
  const visit = (node: NodeResult): void => {
    const societyId = node.runResult.societyId;
    for (const event of node.runResult.trace.events) {
      const message = event.kind === "agent.message.sent" ? event.message : undefined;
      const subtaskId = message?.metadata?.["subtaskId"];
      if (message?.intent !== "response" || typeof subtaskId !== "string" || subtaskId.length === 0) continue;
      const memberId = message.from.id;
      const key = `${societyId}\0${memberId}\0${subtaskId}`;
      const error = memberFailure(message.content, subtaskId, memberId);
      results.set(key, error === undefined
        ? { societyId, memberId, subtaskId, status: "succeeded" }
        : { societyId, memberId, subtaskId, status: "failed", error });
    }
    for (const child of node.subResults.values()) visit(child);
  };
  visit(root);
  return [...results.values()];
}

/**
 * Every decomposition diagnostic recorded anywhere in the finished tree, oldest society first.
 *
 * A dropped child is a fact about the caller's PLAN, and the runtime already records it
 * (`child-rejected-duplicate-objective`, `child-rejected-unknown-role`, …). Until this existed it
 * reached `SocietyRunResult` and stopped there: the delegate tool's output object never carried it, so
 * a caller whose plan was silently reduced had no way to learn that from the answer it got back
 * (GATE-CMP-021). Sub-societies are walked too, because a child node's dropped lane is equally invisible.
 */
export function collectDecompositionDiagnostics(root: NodeResult): JsonObject[] {
  const collected: JsonObject[] = [];
  const walk = (node: NodeResult): void => {
    for (const diagnostic of node.runResult.decompositionDiagnostics ?? []) {
      collected.push({
        societyId: node.runResult.societyId,
        code: diagnostic.code,
        message: diagnostic.message,
        ...(diagnostic.subtaskId !== undefined ? { subtaskId: diagnostic.subtaskId } : {}),
      });
    }
    for (const child of node.subResults.values()) walk(child);
  };
  walk(root);
  return collected;
}

/**
 * The ids of the societies in a tree result whose lanes were the runtime's own fallback lanes
 * (`SocietyRunResult.planSubstituted`), root first, then each child in turn.
 */
export function collectSubstitutedSocietyIds(root: NodeResult): string[] {
  const collected: string[] = [];
  const walk = (node: NodeResult): void => {
    if (node.runResult.planSubstituted === true) collected.push(node.runResult.societyId);
    for (const child of node.subResults.values()) walk(child);
  };
  walk(root);
  return collected;
}

/**
 * The default quoted-criterion checks (`SocietyRunResult.criterionChecks`) of every society in a tree
 * result, root first, then each child in turn, each with its society id. A subtask checked more than once
 * (a later attempt) keeps only its latest check, so a lane a later attempt satisfied is not reported unmet.
 */
export function collectCriterionChecks(root: NodeResult): JsonObject[] {
  const collected = new Map<string, JsonObject>();
  const walk = (node: NodeResult): void => {
    const societyId = node.runResult.societyId;
    for (const check of node.runResult.criterionChecks ?? []) {
      collected.set(`${societyId}\0${check.subtaskId}`, {
        societyId,
        subtaskId: check.subtaskId,
        memberId: check.assignee,
        attempt: check.attempt,
        successCriterion: check.successCriterion,
        claims: [...check.claims],
        missing: [...check.missing],
        satisfied: check.satisfied,
      });
    }
    for (const child of node.subResults.values()) walk(child);
  };
  walk(root);
  return [...collected.values()];
}

/** Every planned lane of a tree result with the objective it was dispatched with, by `societyId\0subtaskId`. */
function dispatchedObjectives(root: NodeResult): Map<string, string> {
  const objectiveByLane = new Map<string, string>();
  const collect = (node: NodeResult): void => {
    for (const dispatched of node.runResult.dispatchedSubtasks ?? []) {
      objectiveByLane.set(`${node.runResult.societyId}\0${dispatched.id}`, dispatched.objective);
    }
    for (const child of node.subResults.values()) collect(child);
  };
  collect(root);
  return objectiveByLane;
}

/** The first line of what a part was asked to do, as a result shows it. */
const firstLine = (words: string): string => (words.trim().split("\n")[0] ?? "").slice(0, 200);

/** A part that is not finished: its first line, and how many lanes with this same work are open. */
export interface OpenPart {
  readonly part: string;
  readonly count: number;
}
/**
 * Of the parts that earlier hand-offs of one run left `open`, those that this one finished, as those results named them.
 * `open` is brought up to date. `planned` are the lanes the lead wrote for this hand-off.
 *
 * Only the same work closes a part: the same text, scope, role, success criterion and dependencies, and one finished
 * lane closes one. A lane that nobody wrote a plan row for closes nothing. A part is not named while another open one
 * has the same first line: in doubt a person hears of it.
 */
export function finishedOpenParts(
  root: NodeResult,
  confirmed: readonly JsonObject[],
  planned: readonly { readonly id: string }[],
  open: Map<string, OpenPart>,
): string[] {
  const settled = new Set(confirmed.map(laneOf));
  const written = root.runResult.planSubstituted === true ? [] : planned;
  const rows = new Map(written.map(({ id, ...row }) => [`${root.runResult.societyId}\0${id}`, row]));
  const work = new Map<string, { readonly part: string; done: number; left: number }>();
  for (const [lane, objective] of dispatchedObjectives(root)) {
    const row = rows.get(lane);
    const key = JSON.stringify([objective, row ?? null]);
    const same = work.get(key) ?? { part: firstLine(objective), done: 0, left: 0 };
    if (!settled.has(lane)) same.left += 1;
    else if (row !== undefined) same.done += 1;
    work.set(key, same);
  }
  const finished = new Set<string>();
  for (const [key, { part, done, left }] of work) {
    const before = open.get(key)?.count ?? 0;
    // The same work that failed in two hand-offs is still one open part.
    const count = Math.max(before - done, left);
    if (count > 0) open.set(key, { part, count });
    else if (open.delete(key)) finished.add(part);
  }
  const stillOpen = new Set([...open.values()].map(({ part }) => part));
  return [...finished].filter((part) => !stillOpen.has(part));
}
const laneOf = (member: JsonObject): string => `${String(ownField(member, "societyId"))}\0${String(ownField(member, "subtaskId"))}`;

/**
 * The planned parts of a delegation that nobody finished or that could not be confirmed, in plan order: the
 * member's name (left out when nobody worked on the part, or its name is not known), the first line of what it was
 * asked to do, and `failed`, `not_run` or `unconfirmed`. `confirmed` are the members whose part stands. In front
 * of them stand `goals`, each once: what was not confirmed as a whole, whatever its members did.
 */
export function unconfirmedParts(
  root: NodeResult,
  confirmed: readonly JsonObject[],
  members: readonly JsonObject[],
  names: ReadonlyMap<string, string>,
  goals: readonly string[] = []
): JsonObject[] {
  const settled = new Set(confirmed.map(laneOf));
  const byLane = new Map(members.map((member) => [laneOf(member), member]));
  const lanes = [...dispatchedObjectives(root)].filter(([lane]) => !settled.has(lane)).map(([lane, objective]): JsonObject => {
    const member = byLane.get(lane);
    const name = member === undefined ? undefined : names.get(String(ownField(member, "memberId")));
    return {
      ...(name !== undefined ? { member: name } : {}),
      part: firstLine(objective),
      status: member === undefined ? "not_run" : ownField(member, "status") === "failed" ? "failed" : "unconfirmed",
    };
  });
  return [...[...new Set(goals)].map((goal) => ({ part: firstLine(goal), status: "unconfirmed" })), ...lanes];
}

// Imported last (hoisted) so the lines above keep their numbers.
import { ownField } from "./own-fields.js";
