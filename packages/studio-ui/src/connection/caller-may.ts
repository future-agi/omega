// Whether THIS caller may do an action the page offers, from the same per-caller list the caller popover shows: info.caller.may, the abilities
// the server's authorization decision allows (see CallerPopover's "You can't" rows). A page that is not behind omega serve, a caller the
// server named no list for, or no caller at all is not refused anything here: the server decides on the attempt, as before. An action the
// list refuses is disabled where it appears, with the one-line reason below, so it is never offered and then answered with a 403. Which
// control offers which action is one table: caller-controls.ts. A refusal that still happens (a 403: the list was read before a change of
// role, or the server decided otherwise at the attempt) is said in place in the same words (refusedOnAttempt), the server's own reason
// after them when the list had allowed it; where the server named no list (omega dev, a caller with none), it says the server refused it.

import type { StudioCallerAbility, StudioInfo } from "@omega/studio-protocol/client";
import { serveOwnStop } from "../app/header-actions.js";
import { useOptionalConnection } from "./ConnectionProvider.js";
import { forbiddenReason, isForbidden } from "./refusal.js";
import { recordRefusal } from "./refusals-seen.js";

/** The one sentence a refusal is said in, for every control and every 403: "Your role can't <action>". */
export function roleCant(action: string): string {
  return `Your role can't ${action}`;
}

/** Whether this page was opened by a shared link. The server says so beside StudioInfo's own fields; the type gets the field in a later release. */
export function onSharedLink(info: StudioInfo | undefined): boolean {
  return (info as (StudioInfo & { readonly sharedLink?: boolean }) | undefined)?.sharedLink === true;
}

/** Why every action is off for who opened a shared link: the server's own words for whatever they ask beside looking. */
export const SHARED_LINK_REASON = "This is a shared link. It is for looking only.";

/** An action only the server operator may take, whatever the caller's role: "Only the server operator can <action>". */
export function operatorOnly(action: string): string {
  return `Only the server operator can ${action}`;
}

/** The abilities the server keeps for its operator (the serve token): no role is given them, so their refusal is the operator's line. */
export const OPERATOR_ONLY_ABILITIES: ReadonlySet<StudioCallerAbility> = new Set<StudioCallerAbility>(["deployment:deploy", "deployment:stop", "source:read", "calls:try", "team:add"]);

/** The one line that says why an action is off, per ability: roleCant's words, or operatorOnly's for an operator-only ability. */
export const CALLER_REFUSED_REASON: Readonly<Record<StudioCallerAbility, string>> = {
  run: roleCant("run agents or send messages"),
  "assistants:create": roleCant("create agents"),
  "assistants:edit": roleCant("edit agents"),
  "assistants:delete": roleCant("delete agents"),
  "prices:write": roleCant("change prices"),
  "deployment:stop": operatorOnly("stop the deployment"),
  "deployment:deploy": operatorOnly("deploy"),
  "threads:create": roleCant("start conversations"),
  "threads:delete": roleCant("delete conversations"),
  "runs:delete": roleCant("delete runs"),
  "source:read": operatorOnly("open an agent's code"),
  // One decision on the server (PATCH of the conversation), so one line for both the rename and the metadata Edit.
  "threads:update": roleCant("rename conversations or edit their metadata"),
  "runs:create": roleCant("run several inputs"),
  "crons:create": roleCant("make schedules"),
  // One update decision on the server for a schedule's Pause, Resume, Edit and Run now (PATCH, and POST run, of the schedule).
  "crons:update": roleCant("change or run schedules"),
  "crons:delete": roleCant("delete schedules"),
  "projects:create": roleCant("create projects"),
  "projects:update": roleCant("rename projects"),
  "projects:delete": roleCant("delete projects"),
  "queues:create": roleCant("create review queues"),
  "queues:delete": roleCant("delete review queues"),
  "queues:add": roleCant("add runs to review queues"),
  "queues:review": roleCant("review runs in queues"),
  // A new version of an evaluator is the same create on the server, so one line for New evaluator, New version and Save.
  "evaluators:create": roleCant("create evaluators"),
  "evaluators:delete": roleCant("delete evaluators"),
  // One decision on the server (an update of the dataset) for adding, importing, editing and removing a test.
  "datasets:update": roleCant("add or change tests"),
  "datasets:delete": roleCant("delete test sets"),
  "experiments:create": roleCant("run tests"),
  // Share link create, rotate and revoke are one decision on the server (runs:share).
  "shares:create": roleCant("share runs"),
  "feedback:create": roleCant("rate runs"),
  // The keyed store's Add, Save and Delete: the deployment store's item writes.
  "store:write": roleCant("change the keyed store"),
  // One update decision on the server for a memory's add, edit and delete.
  "memory:write": roleCant("add or change memories"),
  "calls:try": operatorOnly("try a call"),
  "team:add": operatorOnly("add an agent to the team")
};

/** The refusal line for `ability` on this server: under omega serve for a project, deployment:stop names this server. */
export function callerRefusedReason(ability: StudioCallerAbility, info?: unknown): string {
  return ability === "deployment:stop" && serveOwnStop(info) ? operatorOnly("stop this server") : CALLER_REFUSED_REASON[ability];
}

/** `null` when the action is allowed (or undecided); else the reason it is off. */
export function refusedReason(info: StudioInfo | undefined, ability: StudioCallerAbility): string | null {
  if (onSharedLink(info)) return SHARED_LINK_REASON;
  const may = info?.caller?.may;
  return may === undefined || may.includes(ability) ? null : callerRefusedReason(ability, info);
}

export function useCallerRefusal(ability: StudioCallerAbility): string | null {
  return refusedReason(useOptionalConnection()?.connection.info, ability);
}

/** The first of `abilities` the list refuses, as its reason; `null` when it allows them all (an action that needs each). */
export function useCallerRefusals(...abilities: readonly StudioCallerAbility[]): string | null {
  const info = useOptionalConnection()?.connection.info;
  for (const ability of abilities) {
    const reason = refusedReason(info, ability);
    if (reason !== null) return reason;
  }
  return null;
}

/** A refusal (403) where the server named no list for this caller (omega dev, or no caller in info): there is no role to speak of. */
export const SERVER_REFUSED_WORDS = "The server refused this";

/**
 * A refusal that still happened (403), in the same words as a control the list turns off, and kept for the caller popover's
 * "You can't" list with the server's own reason; undefined for any other failure, which the caller says as before. The role's
 * words are said only where the server named this caller's list (`info`, as the connection holds it at the attempt); elsewhere
 * (omega dev, a caller with no list) the line is SERVER_REFUSED_WORDS.
 */
export function refusedOnAttempt(error: unknown, ability: StudioCallerAbility, info: StudioInfo | undefined): string | undefined {
  if (!isForbidden(error)) return undefined;
  recordRefusal(ability, forbiddenReason(error));
  return roleWords(error, callerRefusedReason(ability, info), info, ability);
}

/**
 * A 403 for an action the list has no ability of its own for ("change schedules"), said as "Your role can't <action>" when the list
 * refuses the ability it goes with (`ability`), with the server's reason after it when the list allowed that; with no list, the server's own refusal.
 */
export function refusedActionOnAttempt(error: unknown, action: string, info: StudioInfo | undefined, ability: StudioCallerAbility): string | undefined {
  if (!isForbidden(error)) return undefined;
  return roleWords(error, roleCant(action), info, ability);
}

/**
 * A 403 in the one voice wherever the server named this caller's list: the role's line alone when the list refuses the ability (its
 * reason is the line), and the role's line with the server's own reason after it when the list allowed it and the server decided
 * otherwise at the attempt (a change of role since the list was read, or a decision about this one item). With no list there is no
 * role to speak of, so the line is the server's refusal.
 */
function roleWords(error: unknown, line: string, info: StudioInfo | undefined, ability: StudioCallerAbility): string {
  if (roleRefused(info, ability)) return line;
  if (info?.caller?.may === undefined) return serverRefused(error);
  const reason = forbiddenReason(error);
  return reason === "" ? line : `${line}. ${reason}`;
}

/** The role is what refused: the server named this caller's list and the list leaves the ability out. */
function roleRefused(info: StudioInfo | undefined, ability: StudioCallerAbility): boolean {
  const may = info?.caller?.may;
  return may !== undefined && !may.includes(ability);
}

/** A 403 for a read or another call no ability names, as the server's refusal; undefined for any other failure. */
export function serverRefusedWords(error: unknown): string | undefined {
  return isForbidden(error) ? serverRefused(error) : undefined;
}

/** A 403 the role does not explain (no list, or a list that allows the ability): the server's refusal, with its reason when it gave one. */
function serverRefused(error: unknown): string {
  const reason = forbiddenReason(error);
  if (reason === SHARED_LINK_REASON) return reason;
  return reason === "" ? SERVER_REFUSED_WORDS : `${SERVER_REFUSED_WORDS}: ${reason}`;
}

/** Whether a line is one of the refusal reasons above (said as it is, never after "Something went wrong:"). */
export function isRefusalWords(text: string | undefined): boolean {
  return text !== undefined && (text === SHARED_LINK_REASON || text.startsWith(SERVER_REFUSED_WORDS) || text.startsWith(roleCant("")) || text.startsWith(operatorOnly("")) || Object.values(CALLER_REFUSED_REASON).includes(text));
}
