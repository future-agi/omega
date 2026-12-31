// The society view's words (UX spec §4.15, §8.2): one concern, pure. What a frame did, a message, a bid and a
// member's state, in words; internal event names never reach a label.

import type {
  SocietyBoardMember, StudioSocietyBid, StudioSocietyControlAction, StudioSocietyControlStatus, StudioSocietyFold, StudioSocietyFrame, StudioSocietyMemberFold, StudioSocietyMessage, StudioSocietyNodeFold
} from "@omega/studio-protocol/client";
import type { MemberTeam } from "./society-controls.js";
import type { SocietyCountedSpend } from "./society-model.js";

/** A role's name as a lane title ("researcher" -> "Researcher"). */
export function roleWord(role: string): string {
  return role === "" ? role : `${role[0]!.toUpperCase()}${role.slice(1)}`;
}

/** The lane of members no roster names: still forming while the society runs, unchosen once it ended. */
export function noRoleWord(ended: boolean): string {
  return ended ? "No role" : "No role yet";
}

export function memberName(fold: StudioSocietyFold, memberId: string): string {
  return fold.members.find((member) => member.memberId === memberId)?.name ?? memberId;
}

/** A node by its goal, or "the society" for the root. */
export function nodeWord(fold: StudioSocietyFold, nodeId: string): string {
  if (nodeId === fold.rootNodeId) return "the society";
  return fold.nodes.find((node) => node.nodeId === nodeId)?.goal ?? nodeId;
}

export function nodeStatusWord(node: StudioSocietyNodeFold): string {
  if (node.status === "contracted") return "Dissolved";
  if (node.verified === true) return "Checked";
  if (node.verified === false) return "Check failed";
  return node.members === null ? "Forming" : "Working";
}

/** What a member is doing now (`ended`: the society has finished, so a member no roster named was not chosen). */
export function memberStateWord(member: StudioSocietyMemberFold, ended: boolean): string {
  if (member.holding.length > 0) return "Working";
  if (member.tasks.given === 0) return member.role === null ? (ended ? "Not chosen" : "Waiting") : "No task yet";
  return `${member.tasks.completed} done${member.tasks.failed > 0 ? `, ${member.tasks.failed} failed` : ""}`;
}

/**
 * Whether a member never had a task. The board starts every member it knows as running, and calls a silent one stalled, so
 * these take their word from the society and need nobody.
 */
export function neverHadTask(member: SocietyBoardMember, folded: StudioSocietyMemberFold | undefined): folded is StudioSocietyMemberFold {
  return folded !== undefined && folded.tasks.given === 0 && member.task === null && member.lines.length === 0
    && (member.status === "running" || member.status === "stalled");
}

/**
 * The board's word for a member: waiting, seated without a task or not chosen when it never had one. Its row shows its latest
 * task, so a member that is paused in one of its teams (`teams`) and works in another says so.
 */
export function boardMemberWord(
  member: SocietyBoardMember, folded: StudioSocietyMemberFold | undefined, ended: boolean, teams: readonly MemberTeam[] = []
): string {
  if (neverHadTask(member, folded)) return memberStateWord(folded, ended);
  const paused = ended ? 0 : teams.filter((team) => team.paused).length;
  if (paused === 0 || member.status === "paused") return member.status;
  return paused === teams.length ? "paused" : `${member.status}, paused in ${paused === 1 ? "one team" : `${paused} teams`}`;
}

/**
 * What a member or a society spent, as its events told it. They tell it only when the member's own code or its provider does, so
 * nothing told is not nothing spent.
 */
export function spendWords({ usd, tokens }: { readonly usd: number; readonly tokens: number }): string {
  return countedSpendWords({ usd: usd > 0 ? usd : null, tokens: tokens > 0 ? tokens : null, partial: false });
}

/** A spend whose figures are null when no event told them, so a zero that was told is shown as one. */
export function countedSpendWords({ usd, tokens, partial }: SocietyCountedSpend): string {
  if (usd === null && tokens === null) return "Spend not reported";
  return [
    ...(usd === null ? [] : [usd > 0 && usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(4)}`]),
    ...(tokens === null ? [] : [`${tokens.toLocaleString("en-US")} tok`]),
    ...(usd === null ? ["cost not reported"] : []),
    ...(partial ? ["part not reported"] : [])
  ].join(" · ");
}

/** What a control did, once the run has taken it. `held` and `paused` say what else keeps the member waiting. */
export function controlWords(
  action: StudioSocietyControlAction, status: StudioSocietyControlStatus, where: string,
  { held = false, paused = false }: { readonly held?: boolean; readonly paused?: boolean } = {}
): string {
  if (status === "not_running") {
    if (action === "hold" || action === "release") return "Nothing was done: no society of this run is running.";
    if (action === "resume") return "Not resumed: this work is not paused, or it is over.";
    return "Nothing was done: this work is over, or the run has ended.";
  }
  switch (action) {
    case "pause": return `Paused in ${where}: no new step there until Resume. A model call that runs now is finished first.`;
    case "resume": return held || status === "queued" ? `Goes on in ${where} after Release swarm: the society is held.` : `Goes on in ${where}.`;
    case "stop": return `Stopped in ${where}.`;
    case "steer": return status === "queued" ? `The note goes to the member with its next step in ${where}.` : `The member has the note in ${where}.`;
    case "hold": return "Held: nobody starts a new task until Release swarm.";
    case "release": return paused ? "Released: the society goes on. This member stays paused until Resume." : "Released: the society goes on.";
  }
}

export function bidWords(bid: StudioSocietyBid): string {
  if (bid.outcome === "abstained") return `Abstained on ${bid.role}`;
  if (bid.outcome === "failed") return `Bid on ${bid.role} failed`;
  return `Bid ${bid.fitScore} for ${bid.role}`;
}

/** One message line for the Messages tab (the member is the one whose panel this is). */
export function messageWords(fold: StudioSocietyFold, message: StudioSocietyMessage, memberId: string): string {
  const where = nodeWord(fold, message.nodeId);
  switch (message.kind) {
    case "agent.task.delegated":
      return message.subtaskId === null ? `Delegated to ${where}` : `Given: ${message.text ?? message.subtaskId}`;
    case "agent.task.progress": return `Wrote: ${message.text ?? ""}`;
    case "agent.task.completed": return `${message.ok === false ? "Failed" : "Done"}: ${message.text ?? message.subtaskId ?? ""}`;
    case "agent.mesh.message": {
      const other = memberName(fold, message.counterpart);
      return message.counterpart === memberId ? `Note to self: ${message.text ?? ""}` : `With ${other}: ${message.text ?? ""}`;
    }
    default: return message.kind;
  }
}

/** What one frame did, in words, for the scrubber's label. */
export function frameWords(fold: StudioSocietyFold, frame: StudioSocietyFrame): string {
  switch (frame.type) {
    case "start": return `The society started with ${frame.candidates.length} candidates`;
    case "bid": {
      const who = memberName(fold, frame.memberId);
      if (frame.outcome === "bid") return `${who} bid ${frame.fitScore} for ${frame.role}`;
      return `${who} ${frame.outcome === "abstained" ? "abstained on" : "could not bid on"} ${frame.role}`;
    }
    case "formed": return `${roleList(fold, frame.members)} formed ${nodeWord(fold, frame.nodeId)}`;
    case "end": return frame.succeeded ? "The society finished" : "The society stopped";
    case "event": return eventWords(fold, frame);
  }
}

function roleList(fold: StudioSocietyFold, members: ReadonlyArray<{ readonly memberId: string; readonly role: string }>): string {
  return members.map((member) => `${memberName(fold, member.memberId)} (${member.role})`).join(", ");
}

function eventWords(fold: StudioSocietyFold, frame: Extract<StudioSocietyFrame, { type: "event" }>): string {
  const meta = frame.metadata ?? {};
  const who = typeof meta.memberId === "string" ? memberName(fold, meta.memberId) : typeof meta.fromId === "string" ? memberName(fold, meta.fromId) : "";
  const where = nodeWord(fold, frame.nodeId);
  switch (frame.kind) {
    case "agent.society.expanded": return `${where} joined as a sub-society`;
    case "agent.society.contracted": return `${where} dissolved`;
    case "agent.task.delegated": return typeof meta.memberId === "string" ? `${who} was given a task in ${where}` : `${who} delegated to ${where}`;
    case "agent.task.progress": return `${who} wrote part of an answer`;
    case "agent.task.completed": return `${who} ${meta.ok === false ? "failed" : "finished"} a task in ${where}`;
    case "agent.mesh.message": return `${typeof meta.from === "string" ? memberName(fold, meta.from) : "A member"} sent a message`;
    case "agent.negotiation.updated":
      if (typeof meta.verifiedOk === "boolean") return `${where} was checked: ${meta.verifiedOk ? "passed" : "failed"}`;
      return `${where} escalated`;
    default: return `${where}: ${frame.kind.replace(/^agent\./, "").replace(/[._]/g, " ")}`;
  }
}
