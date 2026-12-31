/**
 * How a named team joins its parts: who leads it, who writes the one answer, and the words for what did not finish.
 *
 * `runNamedTeam` hands a {@link SocietyTeamJoin} to its society under {@link SOCIETY_TEAM_JOIN}. A society without one
 * (every `runSociety` a host starts itself, the terminal's society) keeps its own choice of integrator and its own notes.
 */
import { stripVTControlCharacters } from "node:util";
import { maskedEventErrorText } from "./known-value-error-text.js";
import { clipForMonitor } from "./metacognition-payload.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import type { SocietyCandidate } from "./society-emergence.js";
import type { SocietyRuntimeOptions, SubtaskProgress } from "./society-runtime.js";
import { REDACTED_PLACEHOLDER, redactSecretsInText } from "./secret-redaction.js";

/** What every member that joins a named team's parts is told. */
export const TEAM_JOIN_PRESERVATION_RULE =
  "Keep every finding of every part in your answer. Your own decision stays the answer: no part takes its place.";

export const SOCIETY_TEAM_JOIN: unique symbol = Symbol("omega.societyTeamJoin");

/** What a named team tells its society about joining. */
export interface SocietyTeamJoin {
  readonly leadId: string;
  /** The roster in its own order. */
  readonly memberIds: readonly string[];
  readonly nameOf: (memberId: string) => string;
  /** Why the member's last call for this part (or `$integration`) did not finish; undefined when it did or was never made. */
  readonly troubleOf: (memberId: string, subtaskId: string) => TeamTrouble | undefined;
  /** What nobody was asked for, one sentence each: a planned part that could not be used, a member the request names. */
  readonly gaps: () => readonly string[];
}

/** Why one member call did not finish, in plain words that follow "because" or a colon. */
export interface TeamTrouble {
  readonly reason: string;
  /** True when a person denied a step the member asked for. */
  readonly denied?: true;
}

export function societyTeamJoinOf(options: SocietyRuntimeOptions): SocietyTeamJoin | undefined {
  return ownField(options as { readonly [SOCIETY_TEAM_JOIN]?: SocietyTeamJoin }, SOCIETY_TEAM_JOIN);
}

// ---------------------------------------------------------------------------
// Who leads
// ---------------------------------------------------------------------------

const LEAD = "(?:leader|lead|chair(?:person|man|woman)?|co[- ]?ordinator|decider)";
/** One word before the title that does not point at somebody else ("reports to the lead", "deputy lead"). */
const TITLE_WORD =
  "(?!(?:to|for|with|by|from|of|under|not|the|and|deputy|vice|assistant)\\s)[\\p{L}\\p{N}-]+\\s+";
const TITLE = `(?:the\\s+|our\\s+|a\\s+|its\\s+)?(?:${TITLE_WORD}){0,2}?${LEAD}(?![\\p{L}'’]|\\s+(?:gen|qualif|scor|list|time))`;
const NAME_ENDS_AS_LEAD = new RegExp(`(?:^| )${LEAD}(?= (?:of|for|and|on) |$)`, "u");
/** "Lead researcher" leads; "Lead generation" and "Chair's assistant" do not. */
const NAME_HAS_LEAD = new RegExp(
  `(?:^| )${LEAD} (?!s |gen|qualif|scor|nurtur|rout|sourc|captur|enrich|list|time|find|hunt)`,
  "u",
);
/**
 * "Deputy lead", "Assistant to the chair", "Not the lead" and "Chair designer" have the word and do not lead. "Vice
 * president, team lead", "Assistant and team lead", "Not-for-profit lead" and "Support to customers lead" do.
 */
const NAME_IS_ANOTHER = new RegExp(
  `(?:^| )(?:(?:(?:deputy|vice|assistant|advis[eo]r|secretary|aide)(?: (?!president |and )\\p{L}+){0,2}|not(?: the| a)?(?: \\p{L}+)?|(?:to|for|under)(?: (?:the|a|our|its)(?: \\p{L}+){0,2}| team)?) ${LEAD}(?= |$)|chair (?:design|mak|build|repair|sell))`,
  "u",
);
const TEXT_SAYS_LEAD = [
  new RegExp(`(?:^|[.;:!?\\n]\\s*|\\b(?:is|are|am|as)\\s+)${TITLE}`, "iu"),
  /(?:^|[.;:!?\n]\s*)(?:decides|(?:leads|chairs|coordinates)\s+(?:the|this|our|a|all)(?![\p{L}]))/iu,
  /\b(?:makes|has|takes)\s+the\s+(?:final|last)\s+(?:decision|say|word)\b/iu,
];

/** `gardenChair`, `garden-chair` and `Garden chair (EU)` as lower-case words. */
function wordsOf(name: string): string {
  return name
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/[^\p{L}]+/gu, " ")
    .trim()
    .toLowerCase();
}

function namedAsLead(pattern: RegExp, name: string): boolean {
  const words = wordsOf(name);
  return regExpTest(pattern, words) && !regExpTest(NAME_IS_ANOTHER, words);
}

function describedAsLead(description: string, member: SocietyCandidate): boolean {
  const known = member.name.trim() || member.id;
  // Without this, each member of a large team costs three searches of the whole text.
  if (!description.toLowerCase().includes(known.toLowerCase())) return false;
  const name = known.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    `${name}(?:\\s*[,(–-]\\s*|\\s+(?:is|acts\\s+as|as)\\s+)${TITLE}`,
    `${name}\\s+(?:leads|chairs|coordinates|decides)(?![\\p{L}])`,
    `(?:${LEAD}(?:\\s+is|\\s*[:=–-])?|(?:led|chaired|coordinated|decided)\\s+by)\\s+(?:the\\s+)?${name}(?![\\p{L}\\p{N}])`,
  ].some((pattern) => regExpTest(new RegExp(`(?<![\\p{L}\\p{N}])${pattern}`, "iu"), description));
}

/**
 * The member that leads: the marked one (`integrator`), else the one the team calls its lead, chair, coordinator or
 * decider (its `metadata.lead`, a member's name or id, the team's name or description, a member's capabilities, in that order),
 * else the first of the roster.
 */
export function namedTeamLead(
  team: {
    readonly members: readonly SocietyCandidate[];
    readonly name?: string;
    readonly description?: string;
    readonly metadata?: object;
  },
  marked?: string,
): string {
  if (marked !== undefined) return marked;
  // A roster from plain JavaScript can lack a name or capabilities.
  const members = team.members.map((member) => ({
    id: member.id,
    name: textOfValue(member.name),
    capabilities: textOfValue(member.capabilities, "\n"),
  }));
  const texts = [ownField(team, "name"), ownField(team, "description")],
    setting = ownField(ownField(team, "metadata") ?? {}, "lead");
  const set = typeof setting === "string" ? setting.trim().toLowerCase() : "";
  const checks: readonly ((member: SocietyCandidate) => boolean)[] = [
    (member) => set !== "" && member.id.toLowerCase() === set,
    (member) => set !== "" && member.name.trim().toLowerCase() === set,
    (member) => namedAsLead(NAME_ENDS_AS_LEAD, member.name),
    (member) => namedAsLead(NAME_HAS_LEAD, member.name),
    (member) => namedAsLead(NAME_ENDS_AS_LEAD, member.id),
    (member) => texts.some((text) => typeof text === "string" && describedAsLead(text, member)),
    (member) => TEXT_SAYS_LEAD.some((pattern) => regExpTest(pattern, member.capabilities.trim())),
  ];
  for (const check of checks) {
    const found = members.find(check);
    if (found !== undefined) return found.id;
  }
  return members[0]!.id;
}

// ---------------------------------------------------------------------------
// Who joins
// ---------------------------------------------------------------------------

interface TeamPart {
  readonly id: string;
  readonly objective: string;
  readonly role: string;
  readonly dependsOn: readonly string[];
}
type TeamProgress = ReadonlyMap<string, SubtaskProgress>;

/** Who writes the team's answer, decided from the roster and how the parts ended, so every run of the same parts chooses the same. */
export interface TeamJoinPlan {
  /** The lead's own closing part, when the plan had it put the others together: its text is the answer and nobody joins again. */
  readonly decision?: { readonly subtaskId: string; readonly text: string };
  /** The members asked to join, one after the other until one answers: the lead, then one that finished a part. */
  readonly askInTurn: readonly string[];
  /** The lead's closing part that never started because another part is missing: the joining step stands in for it. */
  readonly absorbedSubtaskId?: string;
}

/** Whether every other part comes before this one. */
function closesPlan(part: TeamPart, parts: readonly TeamPart[]): boolean {
  const byId = new Map(parts.map((candidate) => [candidate.id, candidate]));
  const before = new Set<string>(),
    pending = [...part.dependsOn];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (before.has(id)) continue;
    before.add(id);
    pending.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return parts.every((candidate) => candidate.id === part.id || before.has(candidate.id));
}

/** The lead's finished part that puts others together: the one that closes the plan, else its last `package` part. */
function leadConclusion(
  team: SocietyTeamJoin,
  parts: readonly TeamPart[],
  progress: TeamProgress,
  textOf: (subtaskId: string) => string | undefined,
): TeamPart | undefined {
  const written = parts.filter(
    (part) => progress.get(part.id)?.assignee === team.leadId && textOf(part.id) !== undefined,
  );
  return (
    written.find((part) => closesPlan(part, parts)) ??
    written.filter((part) => part.role === "package" && part.dependsOn.length > 0).at(-1)
  );
}

/** `textOf` gives a part's own written result, or undefined when it has none. */
export function planTeamJoin(
  team: SocietyTeamJoin,
  parts: readonly TeamPart[],
  progress: TeamProgress,
  textOf: (subtaskId: string) => string | undefined,
): TeamJoinPlan {
  const own = parts.filter((part) => progress.get(part.id)?.assignee === team.leadId);
  const closing = own.find((part) => closesPlan(part, parts));
  const conclusion = leadConclusion(team, parts, progress, textOf);
  // A closing `package` part is the joined answer; a closing review or change is only one more part for the lead to join.
  if (
    conclusion !== undefined &&
    conclusion === closing &&
    (closing.role === "package" || parts.length === 1)
  ) {
    return { decision: { subtaskId: closing.id, text: textOf(closing.id)! }, askInTurn: [] };
  }
  const leadDropped =
    own.some((part) => team.troubleOf(team.leadId, part.id) !== undefined) &&
    own.every((part) => textOf(part.id) === undefined);
  const finished = team.memberIds.find(
    (memberId) =>
      memberId !== team.leadId &&
      parts.some(
        (part) =>
          progress.get(part.id)?.assignee === memberId && progress.get(part.id)?.state === "done",
      ),
  );
  return {
    // Nobody rewrites what the lead concluded from the parts of others.
    askInTurn: [
      ...(leadDropped ? [] : [team.leadId]),
      ...(finished !== undefined && conclusion === undefined ? [finished] : []),
    ],
    ...(closing !== undefined &&
    textOf(closing.id) === undefined &&
    team.troubleOf(team.leadId, closing.id) === undefined
      ? { absorbedSubtaskId: closing.id }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// What people read
// ---------------------------------------------------------------------------

/** What a model thought before it answered stands beside its answer in a list of parts, and is no part of it. */
function isThought(item: unknown): boolean {
  const type = typeof item === "object" && item !== null ? ownField(item, "type") : undefined;
  return type === "thinking" || type === "redacted_thinking" || type === "reasoning";
}

function textsOfList(list: readonly unknown[]): string[] {
  return list.flatMap((item) => {
    if (isThought(item)) return [];
    const text = typeof item === "object" && item !== null ? ownField(item, "text") : item;
    return typeof text === "string" ? [text] : [];
  });
}

/** The names the providers give to a part that is only text. */
const TEXT_TYPES: ReadonlySet<string> = new Set(["text", "output_text", "input_text"]);

/** Whether a list's item is a text and nothing more: `{ text, page: 2 }` and an image part hold more. */
function isOnlyText(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return typeof item === "string";
  if (typeof ownField(item, "text") !== "string") return false;
  const type = ownField(item, "type");
  return typeof type === "string" ? TEXT_TYPES.has(type) : Object.keys(item).length === 1;
}

/**
 * `value` as text, also when plain JavaScript or a server's answer has something else where a text belongs: a list gives
 * its texts (also those of `{ text }` parts) when it holds nothing else, any other list or object its JSON, an empty one
 * and nothing the empty text. A model's thinking is left out. It never throws.
 */
export function textOfValue(value: unknown, between = ", "): string {
  if (typeof value === "string") return value;
  try {
    if (typeof value !== "object" || value === null) return String(value ?? "");
    const list = Array.isArray(value) ? value.filter((item) => !isThought(item)) : undefined;
    if (list?.every(isOnlyText)) return textsOfList(list).join(between);
    const json = JSON.stringify(list ?? value) ?? "";
    return json === "[]" || json === "{}" ? "" : json;
  } catch {
    return "";
  }
}

/**
 * What `value` says in words, for the reason of a part that did not finish: a text, or a list's texts. Any other object
 * says nothing: a server's answer that a member throws or hands on holds headers and cookies nobody meant to pass on. It
 * never throws.
 */
function wordsOfValue(value: unknown): string {
  try {
    if (Array.isArray(value)) return textsOfList(value).join(", ");
    return typeof value === "object" || typeof value === "function" ? "" : String(value ?? "");
  } catch {
    return "";
  }
}

/** What a thrown value says in words: its own `message`, or a thrown text or list of texts. It never throws. */
export function wordsOfThrown(error: unknown): string {
  try {
    if (typeof error !== "object" || error === null) return wordsOfValue(error);
    return wordsOfValue(
      error instanceof Error ? error.message : (ownField(error, "message") ?? error),
    );
  } catch {
    return "";
  }
}

/** What a member threw, as `memberResults` keeps it: an Error's own `message`, whatever it is (undefined when it cannot be read), else a text. */
export function messageOfThrown(error: unknown): unknown {
  try {
    return error instanceof Error ? error.message : wordsOfThrown(error) || String(error);
  } catch {
    return undefined;
  }
}

/** Escape codes and other control characters taken out; line breaks and tabs stay. */
function withoutControls(text: string): string {
  return stripVTControlCharacters(text).replace(/[^\P{Cc}\s]/gu, "");
}

/**
 * What the errors of servers and databases hold beside the shared shapes: a cookie header, a signed address, a bearer
 * token in lower case, a password with a `/` in an address. The lengths keep a long text cheap to search.
 */
const ERROR_TEXT_CREDENTIALS: readonly RegExp[] = [
  /(\bcookie:\s{0,9})(?=[^\s=;]{1,100}=)[^\r\n]+/gi,
  /([?&][\w-]{0,40}(?:signature|sig)=)[^&\s"'#]+/gi,
  /(\bbearer\s{1,9})(?=[a-z._~+/-]{0,200}\d)[\w.~+/-]{16,}=*/gi,
  /(:\/\/[^\s:/@]{0,200}:)(?!\d{1,5}\/)[^\s@]{1,200}(?=@)/g,
];

/** `text` with known credentials, and whatever looks like one, hidden; the same text when it holds none. */
export function credentialFreeText(text: string): string {
  // Taken out first: a colour code or a zero-width space inside a key would hide it from the search.
  const plain = regExpReplace(withoutControls(text), /\p{Cf}/gu, "");
  let clean = redactSecretsInText(maskedEventErrorText(plain));
  for (const shape of ERROR_TEXT_CREDENTIALS)
    clean = regExpReplace(clean, shape, `$1${REDACTED_PLACEHOLDER}`);
  return clean === plain ? text : clean;
}

/** `text` on one line, without control characters, at most `max` long. */
export function onOneLine(value: unknown, max: number): string {
  return clipForMonitor(withoutControls(textOfValue(value)), max);
}

/** What a host's error or a failed answer says in words, on one line, with credentials hidden and member ids given as names. */
export function plainTeamText(value: unknown, members: readonly SocietyCandidate[]): string {
  let plain = credentialFreeText(wordsOfValue(value));
  for (const member of members) {
    const name = textOfValue(member.name);
    if (member.id.length > 7 && name.trim()) plain = plain.split(member.id).join(name);
  }
  return onOneLine(plain, 200).replace(/\.$/, "");
}

export function plainTeamDuration(ms: number): string {
  const [count, unit] =
    ms >= 90_000
      ? [Math.round(ms / 60_000), "minute"]
      : [Math.max(1, Math.round(ms / 1000)), "second"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** `it did not finish within 3 minutes`, from the runtime's own text for a call that ran out of time. */
export function plainTimeout(text: string): string | undefined {
  const ms = /(?:timed out after|did not finish within) (\d+)ms/.exec(text)?.[1];
  return ms === undefined ? undefined : `did not finish within ${plainTeamDuration(Number(ms))}`;
}

/** The limit that stopped the run, with the name of the setting that raises it. */
function plainStop(terminatedBy: string | undefined): string {
  const [, limit, count] = /^(\w+):(\d+)$/.exec(terminatedBy ?? "") ?? [];
  const n = Number(count),
    many = (word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
  switch (limit) {
    case "maxSubtaskRuns":
      return `the run reached its limit of ${many("part")} (maxSubtaskRuns)`;
    case "maxRounds":
      return `the run reached its limit of ${many("round")} (maxRounds)`;
    case "maxMessages":
      return `the run reached its limit of ${many("message")} (maxMessages)`;
    case "maxStallRounds":
      return `the run stopped after ${many("round")} without a finished part (maxStallRounds)`;
    case "maxWallClockMs":
      return `the run's time of ${plainTeamDuration(n)} was over (maxWallClockMs)`;
    default:
      return "the run stopped before it";
  }
}

export interface TeamAnswerInput {
  readonly team: SocietyTeamJoin;
  readonly plan: TeamJoinPlan;
  readonly parts: readonly TeamPart[];
  readonly progress: TeamProgress;
  readonly textOf: (subtaskId: string) => string | undefined;
  readonly terminatedBy: string | undefined;
}

/** Why a part is not done, for the member that joins and for the reader. */
export function teamPartReason(input: Omit<TeamAnswerInput, "plan">, part: TeamPart): string {
  const progress = input.progress.get(part.id);
  const trouble =
    progress === undefined ? undefined : input.team.troubleOf(progress.assignee, part.id);
  if (trouble !== undefined) return trouble.reason;
  const reason = progress?.failReason ?? "";
  if (reason === "dependency not completed") {
    const missing = part.dependsOn
      .filter((id) => input.textOf(id) === undefined)
      .flatMap((id) => input.progress.get(id)?.assignee ?? []);
    return `it did not start, because it needs the part of ${[...new Set(missing)].map(input.team.nameOf).join(" and ") || "another member"}`;
  }
  const quoted = /does not contain the quoted text its success criterion requires: (.*)$/s.exec(
    reason,
  )?.[1];
  if (quoted !== undefined)
    return `its answer does not contain the exact text the plan asked for: ${onOneLine(quoted, 200)}`;
  return `it did not start, because ${plainStop(input.terminatedBy)}`;
}

/** The finished parts in plan order, each under its member's name; what the lead concluded from others comes first. */
export function finishedTeamParts(input: Omit<TeamAnswerInput, "plan" | "terminatedBy">): string {
  const parts = input.parts.filter((part) => input.textOf(part.id) !== undefined);
  const first = leadConclusion(input.team, input.parts, input.progress, input.textOf);
  const ordered = first === undefined ? parts : [first, ...parts.filter((part) => part !== first)];
  return ordered
    .map(
      (part) =>
        `${input.team.nameOf(input.progress.get(part.id)!.assignee)}:\n${input.textOf(part.id)}`,
    )
    .join("\n\n");
}

/**
 * The team's answer: `body`, then, when something is missing, one plain sentence per part and per member that could not
 * join, and what to do next. With nothing missing it is `body` itself.
 */
export function composeTeamAnswer(
  input: TeamAnswerInput & {
    readonly body: string;
    /** The members asked to join, in order; the last one answered when `joined`. */
    readonly asked: readonly string[];
    readonly joined: boolean;
    /** Why the joining step did not run or did not answer, when no asked member says so itself. */
    readonly joinReason: string | undefined;
    /** What nobody was asked for ({@link SocietyTeamJoin.gaps}). */
    readonly gaps: readonly string[];
  },
): string {
  const { team, parts, progress, asked, joined, gaps } = input;
  const isOpen = (part: TeamPart): boolean => progress.get(part.id)?.state !== "done";
  // The joining step did the lead's closing part, which only waited for the parts that are open anyway.
  const waited =
    asked.length > 0 &&
    parts.some((part) => isOpen(part) && part.id !== input.plan.absorbedSubtaskId)
      ? input.plan.absorbedSubtaskId
      : undefined;
  const listed = parts.filter((part) => part.id !== waited),
    open = listed.filter(isOpen);
  const finished = listed.length - open.length;
  const writer = joined ? asked[asked.length - 1] : undefined;
  const notJoined = asked.filter((memberId) => memberId !== writer);
  const isJoined = joined && (writer === undefined || writer === team.leadId);
  if (open.length === 0 && isJoined && gaps.length === 0) return input.body;
  const ownerOf = (part: TeamPart): string => progress.get(part.id)?.assignee ?? "";
  const lines = [
    open.length === 0
      ? isJoined
        ? "Partly done: a piece of the request has no answer."
        : "Partly done: every part is finished, but the lead did not put them together."
      : finished > 0
        ? `Partly done: ${finished} of ${listed.length} parts ${finished === 1 ? "is" : "are"} finished.`
        : "Not done: no part is finished.",
    ...open.map(
      (part) =>
        `- ${team.nameOf(ownerOf(part))}, "${onOneLine(part.objective, 120)}": ${teamPartReason(input, part)}.`,
    ),
    ...gaps.map((gap) => `- ${gap}`),
    ...notJoined.map(
      (memberId) =>
        `- ${team.nameOf(memberId)} could not put the parts together: ${team.troubleOf(memberId, "$integration")?.reason ?? input.joinReason ?? "it gave no answer"}.`,
    ),
  ];
  if (writer !== undefined && writer !== team.leadId) {
    lines.push(
      `${team.nameOf(writer)} put the finished parts together in place of ${team.nameOf(team.leadId)}, who leads the team.`,
    );
  }
  if (!joined && input.body !== "") {
    if (asked.length === 0)
      lines.push(
        `- Nobody put the parts together: ${input.joinReason ?? "no member that finished was left to do it"}.`,
      );
    lines.push("The finished parts are above, as their members wrote them.");
  }
  const denied =
    open.some((part) => team.troubleOf(ownerOf(part), part.id)?.denied) ||
    notJoined.some((memberId) => team.troubleOf(memberId, "$integration")?.denied);
  lines.push(
    open.length === 0 && isJoined
      ? "To get it, ask for it in a new run."
      : denied
        ? "To finish, run the team again and allow the denied step, or leave that step out of the request."
        : /^max\w+:\d+$/.test(input.terminatedBy ?? "")
          ? "To finish, raise that limit and run the team again."
          : "To finish, run the team again.",
  );
  return input.body === "" ? lines.join("\n") : `${input.body}\n\n${lines.join("\n")}`;
}
