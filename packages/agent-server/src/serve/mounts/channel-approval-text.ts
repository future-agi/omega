import { approvalOutcomeLine, toApprovalRecord, type ApprovalDecisionKind, type ApprovalRecordV1, type ChannelApprovalShape } from "@omega/studio-protocol";
import { StudioClientError, type StudioInterrupt } from "@omega/studio-protocol/client";

/**
 * The approval texts every chat channel (Slack, Teams, Telegram, WhatsApp, Gmail) shows. A prompt renders the approval
 * record (title, detail, the choices it allows) and who may decide; a decision becomes one line from
 * `approvalOutcomeLine`, "Approved by <display>" or "Denied by <display>: <reason>". Platform escaping stays with the
 * caller: Slack passes `<@id>` as a display, and Gmail masks credentials before the record reaches the prompt.
 */

/** The who-may-decide text when no one in the channel may decide. */
export const CHANNEL_WHO_MAY_DECIDE_NONE = "no one in this channel; decide in Studio";
/** Most deciders a prompt names; the rest are counted. */
export const CHANNEL_WHO_MAY_DECIDE_SHOWN = 10;
/** Longest display name a channel shows, in characters. */
export const CHANNEL_DISPLAY_LIMIT = 64;
/** The fallback name for a clicker whose platform sent none. */
export const CHANNEL_DISPLAY_FALLBACK = "a team member";

const DEFAULT_LABELS: Readonly<Record<ApprovalDecisionKind, string>> = Object.freeze({
  approve: "Approve", deny: "Deny", edit: "Edit", respond: "Respond", answer: "Answer", continue: "Continue"
});
const TITLE_LIMIT = 200;
const REASON_LIMIT = 500;
const ELLIPSIS = "…";

/** What a prompt needs from an approval record. */
export interface ChannelApprovalView {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly allowed: readonly ApprovalDecisionKind[];
}
/** A rendered prompt: `body` (title, detail, choices), `who` (who may decide) and `text`, both joined by a line break. */
export interface ChannelApprovalPrompt {
  readonly body: string;
  readonly who: string;
  readonly text: string;
}

/** At most `max` characters (code points), with an ellipsis when cut. */
function clip(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return max <= 0 ? "" : chars.slice(0, max - 1).join("") + ELLIPSIS;
}
const length = (text: string) => [...text].length;
/** `a`, `a or b`, `a, b or c`. */
const choices = (items: readonly string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;

/** A name a person or platform chose, kept to one short printable line; `fallback` when nothing printable is left. */
export function channelDisplayName(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? [...value.replace(/[\p{C}\p{Z}]+/gu, " ").trim()].slice(0, CHANNEL_DISPLAY_LIMIT).join("").trim() : "";
  return text === "" ? fallback : text;
}

/**
 * `text` for a Teams Adaptive Card TextBlock (whose text is markdown) that shows as typed: each backslash, `[`, `]`, `(`, `)`,
 * `*`, `_`, backtick and `<` is backslash-escaped, so approval text or a clicker's name cannot add a link, emphasis,
 * code or a mention.
 */
export function channelTeamsText(text: string): string {
  return text.replace(/[\\[\]()*_`<]/g, "\\$&");
}

/** `Who may decide: a, b and 3 more`, from displays the caller has already escaped for its platform. */
export function channelWhoMayDecide(deciders: readonly string[]): string {
  if (deciders.length === 0) return `Who may decide: ${CHANNEL_WHO_MAY_DECIDE_NONE}`;
  const shown = deciders.slice(0, CHANNEL_WHO_MAY_DECIDE_SHOWN).join(", ");
  const more = deciders.length - CHANNEL_WHO_MAY_DECIDE_SHOWN;
  return `Who may decide: ${shown}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * The prompt for one approval, at most `max` characters: the record's title, its detail, the choices it allows
 * (labelled as the channel's buttons or reply words, `labels` overriding the default per decision) and who may decide.
 * Only the detail is shortened to fit, so the title, the choices and who may decide stay readable.
 */
export function channelApprovalPrompt(record: ChannelApprovalView, deciders: readonly string[], max: number,
  labels: Partial<Record<ApprovalDecisionKind, string>> = {}): ChannelApprovalPrompt {
  const title = clip(record.title.trim(), TITLE_LIMIT);
  const choiceLine = `Choices: ${choices(record.allowed.map(decision => labels[decision] ?? DEFAULT_LABELS[decision]))}`;
  const who = clip(channelWhoMayDecide(deciders), Math.max(64, Math.floor(max / 3)));
  const detail = record.detail?.trim() ?? "";
  // Three or four lines joined by line breaks; the detail takes whatever room is left.
  const fixed = length(title) + length(choiceLine) + length(who) + 2;
  const room = max - fixed - 1;
  const lines = [title, ...(detail === "" || room < 2 ? [] : [clip(detail, room)]), choiceLine];
  const body = lines.join("\n");
  const text = clip(`${body}\n${who}`, max);
  return { body: clip(body, max), who, text };
}

/**
 * The record a channel prompt renders for a pending Studio interrupt: `approvers` are the ids that may decide in
 * `channel`. A prompt is only posted for a pending interrupt, so an absent resolution reads as none.
 */
export function channelApprovalRecord(interrupt: StudioInterrupt, approvers: readonly string[], channel: string): ApprovalRecordV1 {
  const resolution = Object.hasOwn(interrupt, "resolution") ? interrupt.resolution ?? null : null;
  return toApprovalRecord({ studio: { ...interrupt, resolution } }, { approvers, channel });
}

/** The record for a channel prompt that is not a Studio interrupt (Slack's upstream approval). */
export function channelPromptRecord(prompt: ChannelApprovalShape, approvers: readonly string[]): ApprovalRecordV1 {
  return toApprovalRecord({ channel: prompt }, { approvers, channel: prompt.channel });
}

/** The line a decided prompt becomes: "Approved by <display>", "Denied by <display>" or "Denied by <display>: <reason>". */
export function channelApprovalDecidedText(decision: "reject" | ApprovalDecisionKind, display: string, reason?: string): string {
  const shown = reason === undefined ? undefined : clip(reason.replace(/\s+/g, " ").trim(), REASON_LIMIT);
  return approvalOutcomeLine(decision === "reject" ? "deny" : decision, display, shown === "" ? undefined : shown);
}

/** The reason a channel sends upstream with a decision: `Denied in <Channel> by <display>` (`Approved in ...` for an approve). */
export function channelDecisionReason(channel: string, decision: "approve" | "reject", display: string): string {
  return `${decision === "approve" ? "Approved" : "Denied"} in ${channel} by ${display}`;
}

/** Whether serve refused a decision because the step's approvers do not name this caller (403 `approval_not_allowed`). */
export function channelApprovalNotAllowed(error: unknown): boolean {
  return error instanceof StudioClientError && error.status === 403 && error.code === "approval_not_allowed";
}
