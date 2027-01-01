import { slashMenuNameOrder } from "./tui/slash-menu-words.js";
import {
  CHAT_COMMAND_CATEGORY_ORDER,
  CHAT_COMMAND_TURN_EFFECT_ORDER
} from "./command-discovery-metadata.js";

export type ChatCompletionResult = [string[], string];

export type ChatCompletionSource = (input: string) => ChatCompletionResult | Promise<ChatCompletionResult>;

const DEFAULT_MAX_PATH_CANDIDATES = 60;
const ABSOLUTE_MAX_PATH_CANDIDATES = 200;
/** Rows of one folder in the `@` list of the full screen, so that a folder with 140 pictures shows all of them. */
const MOST_ROWS_OF_A_FOLDER = 2_000;
/**
 * Upper bound on how many raw directory entries the `@`-mention dropdown (I4) probes for file/dir kind in
 * one listing. The probe is one sandbox call per entry, fetched once per directory and cached by the
 * composer, so this bounds the cost on pathological directories (e.g. a `node_modules` root). Typical
 * project source directories sit far below it; the pure prefix filter narrows the visible rows afterward.
 */
const MENTION_DIR_ENTRY_PROBE_LIMIT = 1_000;
/** How many `@`-mention entries are classified at once (bounded so a huge directory cannot fan out). */
const MENTION_CLASSIFY_CONCURRENCY = 32;
const COMMAND_DISCOVERY_FILTER_COMPLETIONS = [
  ...CHAT_COMMAND_CATEGORY_ORDER.flatMap((category) => [
    `/commands --category ${category}`,
    `/commands --category ${category} --json`
  ]),
  ...CHAT_COMMAND_TURN_EFFECT_ORDER.flatMap((effect) => [
    `/commands --effect ${effect}`,
    `/commands --effect ${effect} --json`
  ])
] as const;

const BRIDGE_SLASH_COMMAND_COMPLETIONS = [
  "/now --json",
  "/activity --json",
  "/activity recent",
  "/activity live",
  "/queue --json",
  "/queue remove",
  "/queue edit",
  "/queue clear",
  "/actions --json",
  "/copy-context --json",
  "/handoff --json",
  "/channels --json",
  "/notifications --json",
  "/commands --json",
  "/commands --all",
  "/commands --all --json",
  ...COMMAND_DISCOVERY_FILTER_COMPLETIONS,
  "/help --home",
  "/help --quickstart",
  "/help setup",
  "/help commands",
  "/help onboarding",
  "/help components",
  "/help actions",
  "/onboarding --json",
  "/onboard --json",
  "/components --json",
  "/status --json",
  "/release checklist",
  "/release checklist --json",
  "/release run",
  "/release run --json",
  "/release evidence",
  "/release evidence --json",
  "/release package",
  "/release package --json",
  "/release package-proof",
  "/release package-evidence",
  "/release notes",
  "/release package-run",
  "/release handoff-proof",
  "/release package-artifact",
  "/release handoff-evidence",
  "/setup next",
  "/setup next --json",
  "/setup wizard",
  "/setup verify",
  "/setup verify --json",
  "/setup progress",
  "/setup progress --json",
  "/setup status",
  "/setup status --json",
  "/setup bootstrap",
  "/setup check",
  "/setup questions",
  "/setup plan",
  "/setup apply",
  "/setup smoke",
  "/workflow context-diff",
  "/workflow m1",
  "/workflow list",
  "/context next",
  "/context repair",
  "/context progress",
  "/context todo",
  // W1-08 shipped enable/disable and MCP.4 shipped reconnect — the discovery surfaces must offer
  // them (finding 28). `/mcp key` stays OUT: it is interactive-UI-only and dead in line mode.
  "/mcp list",
  "/mcp get",
  "/mcp reconnect",
  "/mcp enable",
  "/mcp disable",
  "/prompts registry",
  "/prompts registry list",
  "/prompts registry get",
  "/prompts get",
  "/permissions queue",
  "/permissions grants",
  // W1-05 durable approval rules (finding 28): rules lists them, revoke <id> removes one.
  "/permissions rules",
  "/permissions revoke",
  "/memory search",
  "/memory ops",
  "/memory conflicts",
  "/memory conflict policy",
  "/memories search",
  "/memories ops",
  "/memories conflicts",
  "/memories conflict policy",
  "/approve list",
  "/approve revoke",
  "/approve clear",
  "/clear chat",
  "/clear context",
  "/clear screen",
  "/fast on",
  "/fast off",
  "/fast status",
  "/import status",
  "/import agents",
  "/delete confirm",
  "/realtime list",
  "/realtime get",
  "/realtime events",
  "/realtime replay",
  "/realtime stats",
  "/realtime close",
  "/society form",
  "/society optimize",
  "/society schedule-plan"
] as const;

const PATH_ARGUMENT_SLASH_COMMANDS = new Set([
  "/add",
  "/mention",
  "/read-only",
  "/readonly",
  "/load",
  "/import",
  "/sandbox-add-read-dir",
  "/add-dir",
  "/save",
  "/export"
]);

export interface ChatCompletionPathEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
  /** It stands behind all others: git leaves it out, or it is a folder of other people's files. */
  readonly isLast?: boolean;
  /** Of a file of this chat: when it was last changed, in milliseconds. */
  readonly changedAt?: number;
  /** Why it stands in the list, for the person. */
  readonly why?: string;
}

export type ChatCompletionListFiles = (path: string) => Promise<readonly string[]>;
/** The rows of one folder. `isCut`: it has more of them, and those behind the cut are found by the start of their names. */
export type ChatCompletionFolder = readonly ChatCompletionPathEntry[] & { readonly isCut?: true };
/** `start`: only names that begin so, taken before the list is cut. */
export type ChatCompletionListPathEntries = (path: string, start?: string) => Promise<ChatCompletionFolder>;

export interface ChatCompletionSourceInput {
  readonly commandNames: readonly string[];
  readonly listFiles?: ChatCompletionListFiles;
  readonly listPathEntries?: ChatCompletionListPathEntries;
  readonly maxPathCandidates?: number;
  /**
   * Bare `@skill` mention tokens for the LIVE (signed + verified) skills — already sanitized to the
   * slash-safe token form (no leading `@`/`/`). When present, an `@`-mention dropdown offers matching
   * skills alongside file paths, so a skill activates by name from the composer. Omitted ⇒ no skill
   * mentions (byte-identical with the prior file-only behavior).
   */
  readonly skillMentionNames?: readonly string[];
  /**
   * Bare `@agent` mention tokens for Society agents/subagents (no leading `@`). Offered in the unified
   * `@`-mention dropdown alongside skills and workspace files.
   */
  readonly agentMentionNames?: readonly string[];
  /** Optional frecency scorer (`score = freq / (1 + ageDays)`) used to rank `@` candidates. */
  readonly frecencyScore?: (candidate: string) => number;
}

export function createChatCompletionSource(input: ChatCompletionSourceInput): ChatCompletionSource {
  const commands = slashMenuNameOrder([...new Set(input.commandNames)]);
  const maxPathCandidates = normalizeCandidateLimit(input.maxPathCandidates);
  return async (line: string): Promise<ChatCompletionResult> => {
    if (line.startsWith("/")) {
      const slash = completeSlashCommand(line, commands);
      if (slash[0].length > 0) {
        return slash;
      }
      if (input.listPathEntries !== undefined) {
        return completeSlashPathArgumentFromEntries(line, commands, input.listPathEntries, maxPathCandidates);
      }
      if (input.listFiles !== undefined) {
        return completeSlashPathArgument(line, commands, input.listFiles, maxPathCandidates);
      }
      return slash;
    }
    let fileResult: ChatCompletionResult;
    if (input.listPathEntries !== undefined) {
      fileResult = await completeMentionPathFromEntries(line, input.listPathEntries, maxPathCandidates);
    } else if (input.listFiles !== undefined) {
      fileResult = await completeMentionPath(line, input.listFiles, maxPathCandidates);
    } else {
      fileResult = [[], line];
    }
    const hasSkills = input.skillMentionNames !== undefined && input.skillMentionNames.length > 0;
    const hasAgents = input.agentMentionNames !== undefined && input.agentMentionNames.length > 0;
    if (!hasSkills && !hasAgents && input.frecencyScore === undefined) {
      return fileResult;
    }
    const skillResult = hasSkills ? completeSkillMentions(line, input.skillMentionNames!) : ([[], fileResult[1]] as ChatCompletionResult);
    const agentResult = hasAgents ? completeAgentMentions(line, input.agentMentionNames!) : ([[], fileResult[1]] as ChatCompletionResult);
    const merged = uniqueCompletionCandidates([...skillResult[0], ...agentResult[0], ...fileResult[0]]);
    const ranked = input.frecencyScore === undefined ? merged : rankCandidatesByFrecency(merged, input.frecencyScore);
    const replaceToken = skillResult[0].length > 0 ? skillResult[1] : agentResult[0].length > 0 ? agentResult[1] : fileResult[1];
    return ranked.length > 0 ? [ranked, replaceToken] : fileResult;
  };
}

/**
 * Candidate `@agent` completions for the active mention token (Society agents & subagents).
 * Same single-segment rules as {@link completeSkillMentions}: no `/`, no `:line-range`, not quoted.
 */
export function completeAgentMentions(input: string, agentMentionNames: readonly string[]): ChatCompletionResult {
  return completeNamedMentions(input, agentMentionNames);
}

/**
 * Candidate `@skill` completions for the active mention token. Skills are offered only for a plain
 * one-segment token (no `/` path separator, no `:line-range` suffix — those are unambiguously file
 * mentions). Prefix-matches the sanitized skill tokens; returns `@token` candidates and the mention
 * token to replace. Pure — the caller merges these with file-path candidates.
 */
export function completeSkillMentions(input: string, skillMentionNames: readonly string[]): ChatCompletionResult {
  return completeNamedMentions(input, skillMentionNames);
}

function completeNamedMentions(input: string, names: readonly string[]): ChatCompletionResult {
  const mention = activeMentionToken(input);
  if (mention === undefined) {
    return [[], input];
  }
  if (!mention.completable || mention.quoted === true || mention.lineRangeSuffix.length > 0 || mention.path.includes("/")) {
    return [[], mention.token];
  }
  const base = mention.path.toLowerCase();
  const hits = uniqueCompletionCandidates(
    names
      .filter((name) => name.length > 0 && name.toLowerCase().startsWith(base))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => `@${name}`)
  );
  return [hits, mention.token];
}

function rankCandidatesByFrecency(candidates: readonly string[], scoreOf: (candidate: string) => number): string[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, score: scoreOf(candidate) }))
    .sort((left, right) => (right.score !== left.score ? right.score - left.score : left.index - right.index))
    .map((item) => item.candidate);
}

export function completeSlashCommand(input: string, commandNames: readonly string[]): ChatCompletionResult {
  if (!input.startsWith("/")) {
    return [[], input];
  }
  const hits = uniqueCompletionCandidates([
    ...commandNames.filter((name) => name.startsWith(input)),
    ...completeBridgeSlashCommand(input, commandNames)
  ]);
  return [hits.length > 0 ? hits : [], input];
}

function completeBridgeSlashCommand(input: string, commandNames: readonly string[]): readonly string[] {
  const availableCommands = new Set(commandNames);
  const slashInput = parseSlashCompletionInput(input);
  if (slashInput === undefined || slashInput.tokens.length === 0) {
    return [];
  }
  const parent = slashInput.tokens[0]!;
  if (!availableCommands.has(parent)) {
    return [];
  }
  if (slashInput.tokens.length === 1 && !slashInput.trailingSpace) {
    return [];
  }
  const candidateTokens = BRIDGE_SLASH_COMMAND_COMPLETIONS
    .map((candidate) => candidate.split(" "))
    .filter((candidate) => candidate[0] === parent);
  const hits = new Set<string>();
  if (slashInput.trailingSpace) {
    for (const candidate of candidateTokens) {
      if (slashInput.tokens.every((token, index) => candidate[index] === token)) {
        const next = candidate.slice(0, slashInput.tokens.length + 1).join(" ");
        if (next.length > input.trim().length) {
          hits.add(next);
        }
      }
    }
    return [...hits];
  }
  const partialIndex = slashInput.tokens.length - 1;
  const prefix = slashInput.tokens.slice(0, partialIndex);
  const partial = slashInput.tokens[partialIndex]!;
  for (const candidate of candidateTokens) {
    if (!prefix.every((token, index) => candidate[index] === token)) {
      continue;
    }
    const candidateToken = candidate[partialIndex];
    if (candidateToken !== undefined && candidateToken.startsWith(partial)) {
      hits.add(candidate.slice(0, partialIndex + 1).join(" "));
    }
  }
  return [...hits];
}

function parseSlashCompletionInput(input: string): {
  readonly tokens: readonly string[];
  readonly trailingSpace: boolean;
} | undefined {
  if (!input.startsWith("/")) {
    return undefined;
  }
  const normalized = input.replace(/\s+/g, " ");
  return {
    tokens: normalized.trim().split(" ").filter((token) => token.length > 0),
    trailingSpace: /\s$/.test(input)
  };
}

function uniqueCompletionCandidates(candidates: readonly string[]): string[] {
  return [...new Set(candidates)];
}

async function completeSlashPathArgument(
  input: string,
  commandNames: readonly string[],
  listFiles: ChatCompletionListFiles,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const arg = activeSlashPathArgument(input, commandNames);
  if (arg === undefined) {
    return [[], input];
  }
  const target = splitMentionPath(arg.path);
  let entries: readonly string[];
  try {
    entries = await listFiles(target.dir);
  } catch {
    return [[], input];
  }

  const candidates: string[] = [];
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [candidates, input];
  }
  const sorted = [...entries]
    .filter((entry) => entry.length > 0 && entry.startsWith(target.base))
    .sort((left, right) => left.localeCompare(right));

  for (const entry of sorted) {
    const relPath = joinCompletionPath(target.dir, entry);
    const kind = await classifyCompletionEntry(relPath, listFiles);
    if (kind === "denied") {
      continue;
    }
    candidates.push(`${arg.prefix}${formatSlashPathCandidate(target.displayPrefix, entry, kind, arg.atPrefix)}`);
    if (candidates.length >= limit) {
      break;
    }
  }
  return [candidates, input];
}

async function completeSlashPathArgumentFromEntries(
  input: string,
  commandNames: readonly string[],
  listPathEntries: ChatCompletionListPathEntries,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const arg = activeSlashPathArgument(input, commandNames);
  if (arg === undefined) {
    return [[], input];
  }
  const target = splitMentionPath(arg.path);
  let entries: readonly ChatCompletionPathEntry[];
  try {
    entries = await listPathEntries(target.dir, target.base);
  } catch {
    return [[], input];
  }
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [[], input];
  }
  const candidates = entries
    .filter(isCompletionPathEntry)
    .filter((entry) => entry.name.length > 0 && entry.name.startsWith(target.base))
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, limit)
    .map((entry) => `${arg.prefix}${formatSlashPathCandidate(target.displayPrefix, entry.name, entry.kind, arg.atPrefix)}`);
  return [candidates, input];
}

function activeSlashPathArgument(
  input: string,
  commandNames: readonly string[]
): { readonly prefix: string; readonly path: string; readonly atPrefix: boolean } | undefined {
  const parsed = parseSlashCompletionInput(input);
  if (parsed === undefined || parsed.tokens.length === 0) {
    return undefined;
  }
  const command = parsed.tokens[0]!;
  if (!PATH_ARGUMENT_SLASH_COMMANDS.has(command) || !commandNames.includes(command)) {
    return undefined;
  }
  const restStart = input.indexOf(command) + command.length;
  const rest = input.slice(restStart);
  if (rest.length === 0) {
    return undefined;
  }
  const match = /(\S*)$/.exec(input);
  const rawToken = parsed.trailingSpace ? "" : match?.[1] ?? "";
  if (rawToken.startsWith("--")) {
    return undefined;
  }
  const atPrefix = command === "/mention" && rawToken.startsWith("@");
  const path = atPrefix ? rawToken.slice(1) : rawToken;
  const prefix = parsed.trailingSpace
    ? input
    : input.slice(0, input.length - rawToken.length);
  return { prefix, path, atPrefix };
}

function formatSlashPathCandidate(
  displayPrefix: string,
  entry: string,
  kind: "file" | "directory",
  atPrefix: boolean
): string {
  const candidate = `${displayPrefix}${entry}${kind === "directory" ? "/" : ""}`;
  return atPrefix ? `@${candidate}` : candidate;
}

export async function completeMentionPath(
  input: string,
  listFiles: ChatCompletionListFiles,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const mention = activeMentionToken(input);
  if (mention === undefined) {
    return [[], input];
  }
  if (!mention.completable) {
    return [[], mention.token];
  }
  const target = splitMentionPath(mention.path);
  let entries: readonly string[];
  try {
    entries = await listFiles(target.dir);
  } catch {
    return [[], mention.token];
  }

  const candidates: string[] = [];
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [candidates, mention.token];
  }
  const sorted = [...entries]
    .filter((entry) => entry.length > 0 && entry.startsWith(target.base))
    .sort((left, right) => left.localeCompare(right));

  for (const entry of sorted) {
    const relPath = joinCompletionPath(target.dir, entry);
    const kind = await classifyCompletionEntry(relPath, listFiles);
    if (kind === "denied" || (mention.lineRangeSuffix.length > 0 && kind === "directory")) {
      continue;
    }
    candidates.push(quotedMentionCandidate(target.displayPrefix, entry, kind, mention.lineRangeSuffix, mention.quoted === true));
    if (candidates.length >= limit) {
      break;
    }
  }
  return [candidates, mention.token];
}

export async function completeMentionPathFromEntries(
  input: string,
  listPathEntries: ChatCompletionListPathEntries,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const mention = activeMentionToken(input);
  if (mention === undefined) {
    return [[], input];
  }
  if (!mention.completable) {
    return [[], mention.token];
  }
  const target = splitMentionPath(mention.path);
  let entries: readonly ChatCompletionPathEntry[];
  try {
    entries = await listPathEntries(target.dir, target.base);
  } catch {
    return [[], mention.token];
  }
  return completeMentionPathEntries(mention, entries, maxCandidates);
}

/** The rows of one folder without those that git leaves out. Without `maxCandidates` all of them, for a list that moves. */
export function completeMentionPathEntries(
  mention: ActiveMentionToken,
  entries: readonly ChatCompletionPathEntry[],
  maxCandidates?: number
): ChatCompletionResult {
  return rowsOfFolder(mention, entries, (entry) => entry.isLast !== true, maxCandidates);
}

function rowsOfFolder(
  mention: ActiveMentionToken,
  entries: readonly ChatCompletionPathEntry[],
  isRow: (entry: ChatCompletionPathEntry) => boolean,
  maxCandidates?: number
): ChatCompletionResult {
  if (!mention.completable) {
    return [[], mention.token];
  }
  const target = splitMentionPath(mention.path);
  const limit = maxCandidates === undefined ? MOST_ROWS_OF_A_FOLDER : normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [[], mention.token];
  }
  const candidates = inOrder(entries)
    .filter((entry) => entry.name.startsWith(target.base) && isRow(entry))
    .filter((entry) => mention.lineRangeSuffix.length === 0 || entry.kind !== "directory")
    .slice(0, limit)
    .map((entry) => formatMentionCandidate(target.displayPrefix, entry.name, entry.kind, mention.lineRangeSuffix));
  return [candidates, mention.token];
}

const byName = new Intl.Collator();
const ordered = new WeakMap<readonly ChatCompletionPathEntry[], readonly ChatCompletionPathEntry[]>();
/** A folder is read once and asked for its rows at each key: its names are put in order once. */
function inOrder(entries: readonly ChatCompletionPathEntry[]): readonly ChatCompletionPathEntry[] {
  const known = ordered.get(entries);
  if (known !== undefined) return known;
  const sorted = entries
    .filter(isCompletionPathEntry)
    .sort((left, right) => Number(left.isLast === true) - Number(right.isLast === true) || byName.compare(left.name, right.name));
  ordered.set(entries, sorted);
  return sorted;
}

/** Why the rows of the `@` menu stand there, by the name of the row: those of the folder, and those that were found. */
export function whyInRows(
  mention: ActiveMentionToken | undefined,
  folder: readonly ChatCompletionPathEntry[],
  found: readonly ChatCompletionPathEntry[]
): ReadonlyMap<string, string> {
  const why = new Map<string, string>();
  if (mention === undefined) return why;
  const { displayPrefix } = splitMentionPath(mention.path);
  const add = (prefix: string, entries: readonly ChatCompletionPathEntry[]): void => {
    for (const entry of entries)
      if (entry.why !== undefined) why.set(formatMentionCandidate(prefix, entry.name, entry.kind, mention.lineRangeSuffix), entry.why);
  };
  add(displayPrefix, folder);
  add("", found); // knows more: when a file of this chat was made
  return why;
}

/** What a search through the project has found, as rows of the `@` menu, without those that are only offered (`mentionRows`). */
export function completeFoundPaths(
  mention: ActiveMentionToken,
  found: readonly ChatCompletionPathEntry[]
): string[] {
  return rowsOfFound(mention, found.filter((entry) => isMeant(entry, mention.path)));
}

function rowsOfFound(mention: ActiveMentionToken, found: readonly ChatCompletionPathEntry[]): string[] {
  return found
    .filter((entry) => mention.lineRangeSuffix.length === 0 || entry.kind !== "directory")
    .map((entry) => formatMentionCandidate("", entry.name, entry.kind, mention.lineRangeSuffix));
}

/**
 * Whether Enter alone may take a found file. A word behind an @ is often a person or a package, and most projects have a file that fits it
 * in what git leaves out, or as soon as the dash does not count. What this chat made is meant.
 */
function isMeant({ name, isLast, changedAt }: ChatCompletionPathEntry, typed: string): boolean {
  if (changedAt !== undefined) return true;
  const letters = typed.toLowerCase();
  return isLast !== true && (!/[-_+ ]/u.test(letters) || name.toLowerCase().includes(letters));
}

/** The rows of the `@` list. `offers`: from there on they are only offered. A sentence with such a word goes out as it was written. */
export type MentionRows = readonly string[] & { readonly offers?: number };

/**
 * First what is letter by letter what was typed, then files and folders, then skills and agents (ranked
 * by frecency when `frecencyScore` is provided). What git leaves out and what fits only without its
 * dash stands behind them.
 */
export function mentionRows(
  mention: ActiveMentionToken,
  listing: { readonly dir: string; readonly entries: readonly ChatCompletionPathEntry[] } | undefined,
  found: readonly ChatCompletionPathEntry[],
  skills: readonly string[],
  agents: readonly string[] = [],
  frecencyScore?: (candidate: string) => number
): MentionRows {
  // The list of the folder can still be the one of the folder before.
  const folder = listing?.dir === splitMentionPath(mention.path).dir ? listing.entries : [];
  const offered = found.filter((entry) => !isMeant(entry, mention.path));
  const behind = [
    ...rowsOfFound(mention, offered.filter(({ isLast }) => isLast !== true)),
    ...rowsOfFolder(mention, folder, ({ isLast }) => isLast === true)[0],
    ...rowsOfFound(mention, offered.filter(({ isLast }) => isLast === true))
  ];
  const rawMeant = [...completeMentionPathEntries(mention, folder)[0], ...completeFoundPaths(mention, found), ...skills, ...agents];
  const meant = frecencyScore === undefined ? rawMeant : rankCandidatesByFrecency(rawMeant, frecencyScore);
  const first = new Set([...[...meant, ...behind].filter((row) => row === mention.token), ...meant]);
  return Object.assign([...new Set([...first, ...behind])], { offers: first.size });
}

export type UnifiedMentionKind = "skill" | "agent" | "file";

export interface UnifiedMentionItem {
  readonly candidate: string;
  readonly kind: UnifiedMentionKind;
  readonly badge: UnifiedMentionKind;
  readonly score: number;
  readonly isOffered?: boolean;
  readonly why?: string;
}

/**
 * Unified `@` mention projection combining skills, Society agents/subagents, and frecency-ranked
 * workspace files into a single typed list with `skill` / `agent` / `file` badges.
 */
export function unifiedMentionItems(input: {
  readonly mention: ActiveMentionToken;
  readonly listing?: { readonly dir: string; readonly entries: readonly ChatCompletionPathEntry[] } | undefined;
  readonly found?: readonly ChatCompletionPathEntry[];
  readonly skills?: readonly string[];
  readonly agents?: readonly string[];
  readonly frecencyScore?: (candidate: string) => number;
}): readonly UnifiedMentionItem[] {
  const { mention, listing, found = [], skills = [], agents = [], frecencyScore } = input;
  const skillCandidates = skills.map((name) => (name.startsWith("@") ? name : `@${name}`));
  const agentCandidates = agents.map((name) => (name.startsWith("@") ? name : `@${name}`));
  const skillSet = new Set(skillCandidates.map((item) => item.toLowerCase()));
  const agentSet = new Set(agentCandidates.map((item) => item.toLowerCase()));
  const rows = mentionRows(mention, listing, found, skillCandidates, agentCandidates, frecencyScore);
  const folder = listing?.dir === splitMentionPath(mention.path).dir ? listing.entries : [];
  const why = whyInRows(mention, folder, found);
  const offersFrom = rows.offers ?? rows.length;
  return rows.map((candidate, index): UnifiedMentionItem => {
    const lower = candidate.toLowerCase();
    const kind: UnifiedMentionKind = skillSet.has(lower)
      ? "skill"
      : agentSet.has(lower)
        ? "agent"
        : "file";
    const detail = why.get(candidate);
    const score = frecencyScore?.(candidate) ?? 0;
    return {
      candidate,
      kind,
      badge: kind,
      score,
      ...(index >= offersFrom ? { isOffered: true } : {}),
      ...(detail !== undefined ? { why: detail } : {})
    };
  });
}

/**
 * Extract directly-typed `@skill-id` tokens from a submitted message even when the user typed and
 * submitted faster than the `@` popup could open (adopted from OpenCode PR `#71331`).
 * Ignores emails (`user@host.com`), quoted file paths (`@"..."`), and strips trailing sentence punctuation.
 */
export function extractDirectSkillMentions(
  message: string,
  knownSkillNames: readonly string[]
): readonly string[] {
  return extractDirectNamedMentions(message, knownSkillNames);
}

/** Extract directly-typed `@agent-id` tokens from a submitted message (same rules as skills). */
export function extractDirectAgentMentions(
  message: string,
  knownAgentNames: readonly string[]
): readonly string[] {
  return extractDirectNamedMentions(message, knownAgentNames);
}

/** Extract both directly-typed `@skill-id` and `@agent-id` tokens in one pass. */
export function extractDirectMentions(
  message: string,
  options: { readonly skills?: readonly string[]; readonly agents?: readonly string[] }
): { readonly skills: readonly string[]; readonly agents: readonly string[] } {
  return {
    skills: options.skills === undefined ? [] : extractDirectNamedMentions(message, options.skills),
    agents: options.agents === undefined ? [] : extractDirectNamedMentions(message, options.agents)
  };
}

function extractDirectNamedMentions(message: string, knownNames: readonly string[]): readonly string[] {
  if (message.length === 0 || knownNames.length === 0 || !message.includes("@")) {
    return [];
  }
  const canonical = new Map<string, string>();
  for (const raw of knownNames) {
    const clean = raw.trim().replace(/^@+/u, "");
    if (clean.length > 0 && !canonical.has(clean.toLowerCase())) {
      canonical.set(clean.toLowerCase(), clean);
    }
  }
  if (canonical.size === 0) {
    return [];
  }
  const found: string[] = [];
  const seen = new Set<string>();
  // Match `@token` preceded by start-of-string or non-word/non-`@` delimiter (skips emails and `@"quoted"`).
  const pattern = /(?:^|[\s([{"'`])@([A-Za-z0-9][A-Za-z0-9._-]*)/gu;
  for (const match of message.matchAll(pattern)) {
    const rawToken = (match[1] ?? "").replace(/[.,:;!?)}\]]+$/u, "");
    if (rawToken.length === 0) continue;
    const hit = canonical.get(rawToken.toLowerCase());
    if (hit !== undefined && !seen.has(hit)) {
      seen.add(hit);
      found.push(hit);
    }
  }
  return found;
}

/**
 * The marked row: the one the person has moved to (`moved`, counted from one). While nobody has moved it is the first one, and none (-1)
 * where that is only offered.
 */
export function markedMention(token: string | undefined, rows: MentionRows, moved = 0): number {
  if (moved > 0) return Math.min(moved, Math.max(1, rows.length)) - 1;
  // A folder whose whole name was typed is meant, also when git leaves it out: Enter goes in.
  return rows.length > 0 && rows.offers === 0 && rows[0] !== `${token}/` ? -1 : 0;
}

/** What the whole project is searched for: the typed path, unless it leads out of the folder or names a folder already. */
export function searchedPath(mention: ActiveMentionToken | undefined): string | undefined {
  if (mention?.completable !== true || mention.path === "" || mention.path.endsWith("/")) return undefined;
  return /^(?:[/~]|\.{1,2}\/)|^[a-z]:/iu.test(mention.path) ? undefined : mention.path;
}

/**
 * List a directory's entries classified as file/directory for the `@`-mention dropdown (I4). Reuses the
 * sandbox-governed `listFiles` plus the SAME file/dir/denied classification as line-based completion, so the
 * picker can never surface a path the sandbox would refuse (denied entries are dropped). A throw from the
 * directory listing itself (denied / missing dir) propagates — the caller catches it and shows no menu. The
 * raw entry count is bounded by `MENTION_DIR_ENTRY_PROBE_LIMIT`; the composer fetches once per directory and
 * the pure `completeMentionPathEntries` filters by the typed prefix in-memory afterward.
 */
export async function listMentionPathEntries(
  dir: string,
  listFiles: ChatCompletionListFiles,
  maxEntries = MENTION_DIR_ENTRY_PROBE_LIMIT
): Promise<readonly ChatCompletionPathEntry[]> {
  const names = await listFiles(dir);
  const limit = Math.max(0, maxEntries);
  const out: ChatCompletionPathEntry[] = [];
  const sorted = [...names].filter((name) => name.length > 0).sort((left, right) => left.localeCompare(right));
  // Each entry is classified by probing it through the SAME sandbox `listFiles` (that probe is also
  // what drops denied paths, so it stays). The probes used to run one after another — up to a
  // thousand sequential directory reads before the dropdown could appear at the repo root or in
  // `node_modules/`. They now run in bounded batches, in order, stopping once the limit is filled.
  for (let at = 0; at < sorted.length && out.length < limit; at += MENTION_CLASSIFY_CONCURRENCY) {
    const batch = sorted.slice(at, at + MENTION_CLASSIFY_CONCURRENCY);
    const kinds = await Promise.all(batch.map((name) => classifyCompletionEntry(joinCompletionPath(dir, name), listFiles)));
    for (let index = 0; index < batch.length && out.length < limit; index += 1) {
      const kind = kinds[index];
      if (kind === undefined || kind === "denied") {
        continue;
      }
      out.push({ name: batch[index]!, kind });
    }
  }
  return out;
}

export interface ActiveMentionToken {
  readonly token: string;
  readonly path: string;
  readonly lineRangeSuffix: string;
  readonly completable: boolean;
  /** The token is written `@"…"` (its closing quote not typed yet). */
  readonly quoted?: boolean;
}

export function activeMentionToken(input: string): ActiveMentionToken | undefined {
  const match = /(?:^|\s)(@"(?:\\.|[^"\\])*|@[^\s@]*)$/.exec(input);
  const token = match?.[1];
  if (token === undefined) {
    return undefined;
  }
  if (token.startsWith('@"')) {
    return { ...mentionPathParts(token, token.slice(2).replace(/\\(["\\])/g, "$1").replace(/\\/g, "/")), quoted: true };
  }
  return mentionPathParts(token, token.slice(1).replace(/\\/g, "/"));
}

function mentionPathParts(token: string, rawPath: string): ActiveMentionToken {
  const lineRange = splitLineRangeSuffix(rawPath);
  if (lineRange !== undefined) {
    return {
      token,
      path: lineRange.path,
      lineRangeSuffix: lineRange.suffix,
      completable: true
    };
  }
  return {
    token,
    path: rawPath,
    lineRangeSuffix: "",
    completable: !rawPath.includes(":")
  };
}

export function splitMentionPath(rawPath: string): {
  readonly dir: string;
  readonly base: string;
  readonly displayPrefix: string;
} {
  const normalized = rawPath.replace(/\\/g, "/");
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex < 0) {
    return { dir: ".", base: normalized, displayPrefix: "" };
  }
  const dirPrefix = normalized.slice(0, slashIndex);
  const displayPrefix = normalized.slice(0, slashIndex + 1);
  return {
    dir: dirPrefix.length > 0 ? dirPrefix : ".",
    base: normalized.slice(slashIndex + 1),
    displayPrefix
  };
}

export async function classifyCompletionEntry(
  relPath: string,
  listFiles: ChatCompletionListFiles
): Promise<"file" | "directory" | "denied"> {
  try {
    await listFiles(relPath);
    return "directory";
  } catch (error) {
    return isSandboxDenied(error) ? "denied" : "file";
  }
}

function joinCompletionPath(dir: string, entry: string): string {
  return dir === "." || dir.length === 0 ? entry : `${dir}/${entry}`;
}

function splitLineRangeSuffix(rawPath: string): { readonly path: string; readonly suffix: string } | undefined {
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/i.exec(rawPath);
  if (match === null) {
    return undefined;
  }
  const pathPart = match[1] ?? "";
  const start = Number(match[2] ?? match[4]);
  const end = Number(match[3] ?? match[5] ?? start);
  if (pathPart.length === 0 || start < 1 || end < start) {
    return undefined;
  }
  return { path: pathPart, suffix: rawPath.slice(pathPart.length) };
}

function isCompletionPathEntry(entry: ChatCompletionPathEntry): boolean {
  return (entry.kind === "file" || entry.kind === "directory") && entry.name.length > 0;
}

function formatMentionCandidate(
  displayPrefix: string,
  entry: string,
  kind: "file" | "directory",
  lineRangeSuffix: string
): string {
  return `@${displayPrefix}${entry}${kind === "directory" ? "/" : ""}${lineRangeSuffix}`;
}

/**
 * The line completer replaces the token with the candidate as it is, so a path with whitespace, a quote or an `@` is
 * written `@"…"` (JSON string escapes) for the send side to read it whole. A directory leaves the closing quote off so
 * typing on drills into it. (The full-screen menu quotes the chosen row with `mentionInMessage`.)
 */
function quotedMentionCandidate(
  displayPrefix: string,
  entry: string,
  kind: "file" | "directory",
  lineRangeSuffix: string,
  quoted: boolean
): string {
  const path = `${displayPrefix}${entry}${kind === "directory" ? "/" : ""}${lineRangeSuffix}`;
  if (!quoted && !/[\s"@]/u.test(path)) {
    return `@${path}`;
  }
  const json = JSON.stringify(path);
  return kind === "directory" ? `@${json.slice(0, -1)}` : `@${json}`;
}

function normalizeCandidateLimit(maxCandidates: number | undefined): number {
  if (maxCandidates === undefined) {
    return DEFAULT_MAX_PATH_CANDIDATES;
  }
  if (!Number.isFinite(maxCandidates)) {
    return DEFAULT_MAX_PATH_CANDIDATES;
  }
  return Math.min(ABSOLUTE_MAX_PATH_CANDIDATES, Math.max(0, Math.floor(maxCandidates)));
}

function isSandboxDenied(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  return /\b(anti-leak|forbidden|denied|not allowed|outside sandbox|outside root|permission)\b/i.test(detail) &&
    !/\b(ENOTDIR|not a directory|EISDIR)\b/i.test(detail);
}

/**
 * How a chosen row of the `@` list stands in the message. A name with a space goes in quotes, so that it is read as one name; behind
 * a folder the quote stays open, and the list goes on inside it.
 */
export function mentionInMessage(row: string): string {
  const isFolder = row.endsWith("/");
  const name = row.slice(1);
  if (!/[\s"]/u.test(name)) return isFolder ? row : `${row} `;
  const quoted = `@"${name.replace(/["\\]/gu, "\\$&")}`;
  return isFolder ? quoted : `${quoted}" `;
}
