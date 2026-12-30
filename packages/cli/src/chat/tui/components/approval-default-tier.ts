import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";

/**
 * What a bare Enter picks on an approval card.
 *
 * One rule: Enter alone is a yes only for a change that stays in the open folder and that `/undo` can take back, and for
 * a page or a search that only reads.
 * Everything else needs the mark moved. People press Enter on an edit card and mean yes, and the card showed them the diff; on
 * `terraform destroy` the same key must not run it. This is the only place that decides it. It decides where the mark
 * stands when the card opens; which key counts, and when, is in consent-gesture.ts.
 *
 * ── THE TABLE (first matching row wins; anything unrecognised is `deny`) ─────────────────────────
 *
 *   browser sign-in takeover                          → deny  (resume only after you signed in)
 *   `once` not offered                                → deny
 *   the card says "Always asks" (`yes.always`)        → deny  (what no answer covers ahead)
 *   file delete                                       → deny  (/undo brings back only what it could keep)
 *   a deny-tier factor (destructive, egress/opaque,
 *     unresolvable_*, network/fetch, shell file write,
 *     an irreversible or other `/plan` step)           → deny  (checked BEFORE the edit row: a factor
 *                                                               that says "destructive" outranks the kind)
 *   a card this terminal's own gate did not raise
 *     (a managed agent, a remote workspace)            → deny  (nothing here can check where it lands,
 *                                                               or that /undo reverts it)
 *   file edit/write, target inside the workspace      → once  (/undo reverts it; the diff is on the card)
 *   file edit/write, target outside or unknown        → deny
 *   a page or a search that only reads, asked about
 *     by this chat's own gate for no other reason      → once  (isOrdinary)
 *   anything else, whatever its risk                  → deny  (a command, a tool, starting helpers)
 *
 * A shell line that writes a file (`writes_workspace_file`) is deny-tier on purpose: it is asked the
 * way an edit is, but nothing snapshots it, so `/undo` cannot take it back.
 *
 * A `/plan` step card is deny-tier whatever risk it names (`irreversible_step`, `<risk>_risk_step`).
 * `stepNeedsApproval` (chat-plan.ts) shows a card only for a step that is high/critical OR NOT
 * reversible, so every low/moderate step card that can exist is an IRREVERSIBLE step — and both its
 * `risk` and its `reversible` flag come from the model's own plan JSON. The step gate is the only gate
 * on the step as a unit (a low-classified `npm publish` inside it auto-runs), so a bare Enter must not
 * approve it.
 *
 * The `once` row needs `fromLocalGate`: the live controller stamps it on a card its own approval gate raised, where
 * `workspaceContained` is computed from the resolved path. A remote workspace's card could claim it, and nothing
 * there can be undone here, so it opens on `deny` (the workspace relay strips the two fields as well).
 *
 * The risk decides nothing here. A low or moderate risk used to open on `once`; in a folder where every command
 * asks, that made Enter a yes to `npm publish` and `kill 1`, which the classifier rates low.
 */
/**
 * Whether a gate request the live controller turns into a card came from ITS OWN foreground gate —
 * the only source the `once` row may trust. A background lane's request carries its `origin` (the
 * lane label, stamped by `laneApprovalChannel`): its gate computed `workspaceContained` against the
 * lane's worktree, not the operator's workspace, so its edits open on deny like any relayed card.
 */
export function approvalFromLocalGate(request: { readonly origin?: string }): boolean {
  return request.origin === undefined;
}

export type ApprovalEnterDefault = Extract<TuiApprovalDecision, "session" | "once" | "deny">;

/** The request fields the tier reads — nothing else about a card can move its default. */
export type ApprovalTierInput = Pick<
  TuiApprovalRequest,
  "risk" | "factor" | "kind" | "takeover" | "allowedDecisions" | "workspaceContained" | "fromLocalGate" | "yes" | "hasHiddenControlCharacters"
> & { readonly command?: string };

/**
 * Factors that keep a card on `deny` also when it calls itself an edit inside the folder. Every card that is no edit
 * is on `deny` already; for those the list gives {@link approvalEnterDefaultReason} its words.
 */
export const APPROVAL_DENY_TIER_FACTORS: ReadonlySet<string> = new Set([
  // destructive shapes
  "recursive_force_remove",
  "recursive_force_remove_root",
  "unknown_destructive_shape",
  "confined_file_delete",
  "file_delete",
  "file_delete_recursive",
  "git_force_push",
  "git_destructive_local",
  "format_filesystem",
  "raw_disk_write",
  "write_to_block_device",
  "host_power_control",
  "fork_bomb",
  "privilege_escalation",
  "world_writable_chmod",
  "destructive_tool",
  // egress / opaque shapes, network and fetch
  "opaque_or_egress_shape",
  "changes_what_is_remembered",
  "remote_pipe_to_shell",
  "command_substitution_shape",
  "network_fetch",
  "package_install",
  "open_world_tool",
  // what the sandbox cannot check in advance (every `unresolvable_*` is matched by prefix below too)
  "unresolvable_shell_construct",
  "unresolvable_path_shape",
  "line_not_fully_checked",
  // a shell line that writes a file: gated like an edit, but not snapshotted for /undo
  "writes_workspace_file",
  // a /plan step gate: shown only for a high/critical or IRREVERSIBLE step, rated by the model itself
  // (every `*_step` factor is matched as a family below too)
  "irreversible_step",
  // tools whose own metadata says risky, or says nothing
  "tool_risk_high",
  "tool_risk_critical",
  "unknown_tool_risk"
]);

/**
 * Is this factor deny-tier? `unresolvable_*` (what the sandbox cannot check in advance) and `*_step`
 * (a `/plan` step gate, whose risk and reversibility are the model's own claims) are matched as
 * families, so a new sibling cannot slip by.
 */
export function isDenyTierFactor(factor: string | undefined): boolean {
  if (factor === undefined) return false;
  const id = factor.trim().toLowerCase();
  return APPROVAL_DENY_TIER_FACTORS.has(id) || id.startsWith("unresolvable_") || id.endsWith("_step");
}

const READING_FACTORS: ReadonlySet<string | undefined> = new Set([undefined, "open_world_tool", "web_fetch_egress"]);

/**
 * A page or a search of this chat's own gate that only reads. No command is among them, also not `npm test`: what such a
 * line runs is what stands in the project, and Omega can have written that a moment ago.
 */
function isOrdinary(request: ApprovalTierInput): boolean {
  if (request.yes?.onlyReads !== true || request.yes.always !== undefined) return false;
  if (request.fromLocalGate !== true || request.takeover !== undefined) return false;
  if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes("once")) return false;
  if (request.hasHiddenControlCharacters === true || request.risk === "critical") return false;
  return READING_FACTORS.has(request.factor?.trim().toLowerCase());
}

/** The option a bare, ARMED Enter commits on this card when the person has not moved the highlight. */
export function approvalEnterDefault(request: ApprovalTierInput): ApprovalEnterDefault {
  if (isForSeveral(request)) return "deny";
  if (isEditCard(request) && !approvalNeedsCare(request) && request.hasHiddenControlCharacters !== true) return isEditsFirst(request) ? "session" : "once";
  return isOrdinary(request) || startsAgents(request) ? "once" : "deny";
}

/** The question before many agents start: it has two answers, and says all that a person has to know in its first two rows. */
const startsAgents = (request: ApprovalTierInput): boolean =>
  request.yes?.enterStarts === true &&
  request.fromLocalGate === true &&
  request.factor === "orchestration" &&
  request.hasHiddenControlCharacters !== true &&
  request.allowedDecisions?.includes("once") !== false;

/** Several new files on one card, of which the own card of one would not mark its yes (several-new-files.ts). */
const isForSeveral = (request: ApprovalTierInput): boolean =>
  request.yes?.files !== undefined && request.yes.marksYes !== true;

/** A change to a file whose card begins with the yes for all edits of the chat. The gate decides that (edit-yes.ts). */
export const isEditsFirst = (request: ApprovalTierInput): boolean =>
  isEditCard(request) && request.yes?.chatFirst === true && request.allowedDecisions?.includes("session") !== false;

const isEditCard = (request: ApprovalTierInput): boolean =>
  request.kind === "file_edit" || request.factor?.trim().toLowerCase() === "file_edit";

/** A card that asks each time or that nothing can take back: a delete, something that leaves the machine, a file outside. */
export function approvalNeedsCare(request: ApprovalTierInput): boolean {
  if (request.takeover !== undefined) return true;
  if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes("once")) return true;
  if (request.yes?.always !== undefined) return true;
  const factor = request.factor?.trim().toLowerCase();
  if (factor === "file_delete" || factor === "file_delete_recursive") return true;
  // Before the edit row: a card whose factor says destructive/egress/irreversible is deny-tier even
  // when its kind says "edit" — the kind never outranks the factor.
  if (isDenyTierFactor(factor)) return true;
  // A card this terminal's own gate did not raise opens on deny whatever it claims about itself.
  if (request.fromLocalGate !== true) return true;
  // Only the gate knows where the path lands; a card that does not say it is inside is not.
  return isEditCard(request) && request.workspaceContained !== true;
}

/** Short reason for the tier, for tests and receipts: why Enter picks what it picks on this card. */
export function approvalEnterDefaultReason(request: ApprovalTierInput): string {
  if (request.takeover !== undefined) return "browser sign-in: resume only after you finished signing in";
  if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes("once")) return "this card does not offer once";
  if (request.yes?.always !== undefined) return `asked each time: ${request.yes.always}`;
  if (isForSeveral(request)) return "several new files: more than an Enter alone gives on the card of one";
  if (startsAgents(request)) return "agents that the person asked for or can stop with Esc, with their number and price in the question";
  const factor = request.factor?.trim().toLowerCase();
  if (factor === "file_delete" || factor === "file_delete_recursive") return "a delete is never the default: /undo can bring back only a file it could keep";
  if (isDenyTierFactor(factor)) return `a ${factor} action is never the default`;
  if (request.fromLocalGate !== true) return "an approval relayed from a remote agent — nothing here can check or undo it";
  if (request.kind === "file_edit" || factor === "file_edit") {
    return request.workspaceContained === true
      ? "an edit inside the workspace — /undo reverts it"
      : "the edit's target is not known to be inside the workspace";
  }
  return `/undo cannot take back a ${request.risk}-risk action that is no file edit`;
}
