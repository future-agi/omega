import { regExpTest } from "../../own-fields.js";
/**
 * What the helpers of a team tell each other, in order of time (pure). Only what was really said or recorded is a
 * message. The newest messages are kept whole in memory; of older ones the first line stays, and what falls out at the
 * front is counted, never forgotten in silence.
 */

export type TeamMessageKind =
  | "wish" // what you asked for
  | "tasks" // tasks that were handed over together
  | "question"
  | "answer"
  | "result"
  | "failed"
  | "stopped"
  | "try" // Omega starts again after a failure
  | "check" // Omega's own check of a result
  | "needs" // a helper asks you for a yes
  | "allowed" // what you answered
  | "said" // what you wrote to a helper
  | "finding" // shared finding posted to the swarm board
  | "handoff" // direct inter-agent handoff or board message
  | "gap" // what followed was not kept
  | "final"; // Omega's answer in the chat

/** Who speaks or is spoken to: `you`, `omega`, or the id of a helper or a team on the board. */
export type TeamParty = string;

export interface TeamMessage {
  readonly no: number;
  readonly at: number;
  readonly kind: TeamMessageKind;
  from: TeamParty;
  to: readonly TeamParty[];
  /** The words themselves, foreign text that was cleaned; empty when there are none. */
  text: string;
  /** What the one who asks says it knows already. */
  readonly context?: string;
  /** True once only the first line is left in memory. */
  shortened?: boolean;
  /** Words of Omega about it: why it failed, that a question was not sent. */
  note?: string;
  /** For `tasks`: each task, in the order of `to`. */
  readonly tasks?: string[];
  /** The question an answer belongs to, and how long it took. */
  readonly answers?: number;
  readonly afterMs?: number;
}

export const FEED_MESSAGES_KEPT = 2_000;
/** Characters of all texts of one feed in memory: with 20 feeds and their rows this stays far below 30 MB. */
export const FEED_CHARS_KEPT = 6_000_000;
const FIRST_LINE_CHARS = 120;
/** Tasks handed over within this time are one message. */
const TOGETHER_MS = 1_000;

/** Tasks and plain results are folded into a number when a large team also talks. */
const FOLDED_KINDS: ReadonlySet<TeamMessageKind> = new Set(["tasks", "result"]);

export class TeamFeed {
  /** The messages in memory, oldest first; `kept[0].no` is the number of the first one. */
  readonly kept: TeamMessage[] = [];
  total = 0;
  private chars = 0;
  /** Everything before this index in `kept` has only its first line left. */
  private shortenedTo = 0;
  private readonly byParty = new Map<TeamParty, number>();
  private readonly byKind = new Map<TeamMessageKind, number>();

  add(message: Omit<TeamMessage, "no">): TeamMessage {
    this.total += 1;
    const added: TeamMessage = { ...message, no: this.total };
    this.kept.push(added);
    this.count(added);
    this.byKind.set(added.kind, (this.byKind.get(added.kind) ?? 0) + 1);
    this.chars += charsOf(added);
    this.bound();
    return added;
  }

  /** A task that is handed over: together with the one before it when they come at once. */
  addTask(at: number, from: TeamParty, to: TeamParty, task: string): TeamMessage {
    const last = this.kept.at(-1);
    if (
      last?.kind === "tasks" &&
      last.from === from &&
      at - last.at <= TOGETHER_MS &&
      last.tasks !== undefined
    ) {
      (last.to as TeamParty[]).push(to);
      last.tasks.push(task);
      this.chars += task.length;
      this.byParty.set(to, (this.byParty.get(to) ?? 0) + 1);
      this.tasks += 1;
      this.bound();
      return last;
    }
    this.tasks += 1;
    return this.add({ at, kind: "tasks", from, to: [to], text: "", tasks: [task] });
  }

  /** How many tasks were handed over; one message can hold several. */
  tasks = 0;

  countOf(kind: TeamMessageKind): number {
    return this.byKind.get(kind) ?? 0;
  }

  /** How many messages a helper wrote or got. */
  countFor(party: TeamParty): number {
    return this.byParty.get(party) ?? 0;
  }

  get(no: number): TeamMessage | undefined {
    const first = this.kept[0]?.no;
    return first === undefined ? undefined : this.kept[no - first];
  }

  /** The numbers of the messages of one helper, or of those that matter in a large team, newest last. */
  shown(filter: { readonly party?: TeamParty; readonly folded?: boolean }): readonly TeamMessage[] {
    if (filter.party === undefined && filter.folded !== true) return this.kept;
    return this.kept.filter(
      (message) =>
        (filter.party === undefined || involves(message, filter.party)) &&
        (filter.folded !== true || !FOLDED_KINDS.has(message.kind)),
    );
  }

  /** Whoever was spoken to under the name `before` is `now` from here on, also in what was said already. */
  becomes(before: TeamParty, now: TeamParty): void {
    const count = this.byParty.get(before);
    if (count === undefined) return;
    this.byParty.delete(before);
    this.byParty.set(now, (this.byParty.get(now) ?? 0) + count);
    for (const message of this.kept) {
      if (message.from === before) message.from = now;
      if (message.to.includes(before))
        message.to = message.to.map((party) => (party === before ? now : party));
    }
  }

  /** The messages in memory without what the person asked for, which they wrote themselves. */
  get said(): readonly TeamMessage[] {
    return this.kept.filter(({ kind }) => kind !== "wish");
  }

  /** How many of the messages in memory have only their first line left. */
  get shortened(): number {
    return this.kept.filter((message) => message.shortened === true).length;
  }

  /** Characters of texts in memory. */
  get size(): number {
    return this.chars;
  }

  /** Leaves only the first line of every message; returns the characters that went. */
  shortenAll(): number {
    const before = this.chars;
    for (const message of this.kept) shorten(message);
    this.shortenedTo = this.kept.length;
    this.chars = this.kept.reduce((sum, message) => sum + charsOf(message), 0);
    return before - this.chars;
  }

  private count(message: TeamMessage): void {
    for (const party of new Set([message.from, ...message.to]))
      this.byParty.set(party, (this.byParty.get(party) ?? 0) + 1);
  }

  private bound(): void {
    if (this.kept.length > FEED_MESSAGES_KEPT + FEED_MESSAGES_KEPT / 10) {
      const gone = this.kept.splice(0, this.kept.length - FEED_MESSAGES_KEPT);
      for (const message of gone) this.chars -= charsOf(message);
      this.shortenedTo = Math.max(0, this.shortenedTo - gone.length);
    }
    while (this.chars > FEED_CHARS_KEPT && this.shortenedTo < this.kept.length - 1) {
      const message = this.kept[this.shortenedTo]!;
      this.shortenedTo += 1;
      const before = charsOf(message);
      shorten(message);
      this.chars -= before - charsOf(message);
    }
  }
}

function charsOf(message: TeamMessage): number {
  return (
    message.text.length +
    (message.context?.length ?? 0) +
    (message.note?.length ?? 0) +
    (message.tasks?.reduce((sum, task) => sum + task.length, 0) ?? 0)
  );
}

function shorten(message: TeamMessage): void {
  const cut = (text: string): string => {
    const line = text.split("\n", 1)[0] ?? "";
    return line.length < text.length || line.length > FIRST_LINE_CHARS
      ? `${line.slice(0, FIRST_LINE_CHARS - 1)}…`
      : line;
  };
  const text = cut(message.text);
  if (text !== message.text) message.shortened = true;
  message.text = text;
  const tasks = message.tasks?.map(cut) ?? [];
  if (tasks.some((task, index) => task !== message.tasks?.[index])) message.shortened = true;
  message.tasks?.splice(0, message.tasks.length, ...tasks);
}

export function involves(message: TeamMessage, party: TeamParty): boolean {
  return message.from === party || message.to.includes(party);
}

/** Semantic badge pill attached to a live Swarm Message Board post. */
export type BoardPostTag = "done" | "finding" | "stall" | "handoff" | "error";

/** Bounded live inter-agent handoff or shared finding shown in inline swarm cards, sidebar board, and the team board. */
export interface BoardHandoffEntry {
  readonly no: number;
  readonly at: number;
  readonly kind: "finding" | "handoff";
  readonly from: string;
  readonly to: string;
  readonly content: string;
  readonly topic?: string;
  readonly tag?: BoardPostTag;
}

/** Max rendered Message Board posts kept in memory per sidebar/board ring buffer. */
export const SWARM_BOARD_RING_CAPACITY = 200;

/** Infer a concise semantic pill tag (`[done]`, `[finding]`, `[stall]`, `[error]`) for a board post. */
const TAG_DONE_RE = /^\[done\](?:\s|$)/iu;
const TAG_STALL_RE = /^\[(?:stall|stalled|blocked)\](?:\s|$)/iu;
const TAG_ERROR_RE = /^\[(?:error|failed|fail)\](?:\s|$)/iu;
const TAG_FINDING_RE = /^\[finding\](?:\s|$)/iu;

export function classifyBoardPostTag(entry: {
  readonly kind: "finding" | "handoff";
  readonly content: string;
  readonly tag?: BoardPostTag;
}): BoardPostTag | undefined {
  if (entry.tag !== undefined) return entry.tag;
  const trimmed = entry.content.trim();
  if (regExpTest(TAG_DONE_RE, trimmed)) return "done";
  if (regExpTest(TAG_STALL_RE, trimmed)) return "stall";
  if (regExpTest(TAG_ERROR_RE, trimmed)) return "error";
  if (regExpTest(TAG_FINDING_RE, trimmed)) return "finding";
  if (entry.kind === "finding") return "finding";
  return undefined;
}

/** Strip redundant leading `[done]` / `[finding]` / `[stall]` / `[error]` tag when the pill is rendered separately. */
export function stripBoardTagPrefix(content: string): string {
  return content
    .replace(/^\[(?:done|finding|stall|stalled|blocked|error|failed|fail)\]\s*/iu, "")
    .trim();
}

const normalizeAgentRef = (ref: string): string => ref.trim().replace(/^@+/u, "").toLowerCase();

/** True when a board post involves any of `agentNames` (as sender, recipient, or `@mention`). */
export function boardEntryMatchesAgent(
  entry: Pick<BoardHandoffEntry, "from" | "to" | "content">,
  agentNames: ReadonlySet<string>,
): boolean {
  if (agentNames.size === 0) return true;
  const fromNorm = normalizeAgentRef(entry.from);
  const toNorm = normalizeAgentRef(entry.to);
  if (agentNames.has(fromNorm) || agentNames.has(toNorm)) return true;
  const mentions = entry.content.matchAll(/@([a-zA-Z0-9._-]+)/gu);
  for (const match of mentions) {
    const mentioned = match[1]?.toLowerCase();
    if (mentioned !== undefined && agentNames.has(mentioned)) return true;
  }
  return false;
}

/** Bounded ring buffer for live Swarm Message Board posts with strictly monotonic sequence numbers. */
export class SwarmBoardRingBuffer {
  readonly capacity: number;
  private readonly items: BoardHandoffEntry[] = [];
  private nextSeq = 0;
  private dropped = 0;

  constructor(capacity = SWARM_BOARD_RING_CAPACITY) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get size(): number {
    return this.items.length;
  }

  get totalSeen(): number {
    return this.nextSeq;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  push(input: Omit<BoardHandoffEntry, "no"> & { readonly no?: number }): BoardHandoffEntry {
    const seq = input.no !== undefined && input.no > this.nextSeq ? input.no : this.nextSeq + 1;
    this.nextSeq = Math.max(this.nextSeq, seq);
    const tag = classifyBoardPostTag({
      kind: input.kind,
      content: input.content,
      ...(input.tag !== undefined ? { tag: input.tag } : {}),
    });
    const entry: BoardHandoffEntry = {
      no: seq,
      at: input.at,
      kind: input.kind,
      from: input.from,
      to: input.to,
      content: input.content,
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
      ...(tag !== undefined ? { tag } : {}),
    };
    this.items.push(entry);
    if (this.items.length > this.capacity) {
      const excess = this.items.length - this.capacity;
      this.items.splice(0, excess);
      this.dropped += excess;
    }
    return entry;
  }

  entries(): readonly BoardHandoffEntry[] {
    return this.items;
  }

  filtered(agentNames?: ReadonlySet<string>): readonly BoardHandoffEntry[] {
    if (agentNames === undefined || agentNames.size === 0) return this.items;
    return this.items.filter((entry) => boardEntryMatchesAgent(entry, agentNames));
  }

  clear(): void {
    this.items.length = 0;
    this.nextSeq = 0;
    this.dropped = 0;
  }
}

const EFFORT_SHORT = new Map<string, string>([
  ["minimal", "min"],
  ["low", "low"],
  ["medium", "med"],
  ["med", "med"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
  ["off", "off"],
]);

/** Shorten a provider/model id for crisp tree pills (`claude-opus-4-6` -> `opus-4.6`). */
export function compactModelLabel(model: string, compact = false): string {
  const raw = model.trim();
  if (raw === "") return "";
  const slash = raw.lastIndexOf("/");
  const base = (slash >= 0 ? raw.slice(slash + 1) : raw).replace(/-\d{8}$/u, "");
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)[.-](\d+)/iu.exec(base);
  if (claude !== null) {
    const family = claude[1]!.toLowerCase();
    return compact ? family : `${family}-${claude[2]}.${claude[3]}`;
  }
  const claudeShort = /^claude-(opus|sonnet|haiku)\b/iu.exec(base);
  if (claudeShort !== null) return claudeShort[1]!.toLowerCase();
  if (compact) {
    const gem = /^gemini-([0-9.]+)/iu.exec(base);
    if (gem !== null) return `gem-${gem[1]}`;
    if (base.length > 12) return `${base.slice(0, 11)}…`;
  }
  return base.length > 18 ? `${base.slice(0, 17)}…` : base;
}

/** Format an agent's optional `model` + `effort` into a crisp Menlo-safe pill (`opus-4.6 · high`). */
export function formatModelEffortPill(
  model?: string,
  effort?: string,
  compact = false,
): string | undefined {
  const m = model === undefined ? "" : compactModelLabel(model, compact);
  const rawEffort = effort?.trim().toLowerCase() ?? "";
  const e = rawEffort === "" ? "" : (EFFORT_SHORT.get(rawEffort) ?? rawEffort);
  if (m !== "" && e !== "") return compact ? `${m}·${e}` : `${m} · ${e}`;
  if (m !== "") return m;
  if (e !== "") return e;
  return undefined;
}
