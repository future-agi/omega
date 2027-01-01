/**
 * Bounded, sanitized snapshot of live and recently-ended agent teams in this chat.
 *
 * Used in two places:
 *   1. `society_status` tool (`live` field) for zero-latency inspection.
 *   2. Non-durable turn context (`OWN_LIST`) injected when teams are running or the person asks
 *      about recent team status/failures — so Omega answers mid-swarm questions immediately
 *      without waiting for running swarms to finish and without leaking secrets, absolute paths,
 *      or untrusted free-form prose into model instructions.
 */
import path from "node:path";
import { redactSecretValuesInText } from "@omega/core";
import type { ActiveWritingClaimSnapshot } from "./active-writing-claims.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { type AgentState, agentStateOf, type JobKind, jobsOf } from "./tui/agent-groups.js";
import type { TeamBoards } from "./tui/team-boards.js";
import { lastOf, type TeamHelper } from "./tui/team-rows.js";

export const MAX_LIVE_TEAMS = 6;
export const MAX_ACTIVE_AGENTS_PER_TEAM = 16;
export const MAX_FAILURES_PER_TEAM = 12;
export const DEFAULT_RECENT_TEAM_WINDOW_MS = 10 * 60_000;
const MAX_CONTEXT_CHARS = 2_400;

export interface LiveTeamAgentSnapshot {
  readonly name: string;
  readonly state: AgentState;
  readonly file?: string;
  readonly action?: string;
  readonly reason?: string;
  readonly elapsedSeconds?: number;
  readonly tries?: number;
}

export interface LiveTeamJobSnapshot {
  readonly id: string; /** What the person and the tools call this swarm while it works: `swarm-1`. */ readonly swarmId?: string;
  readonly kind: JobKind;
  readonly name: string;
  readonly about: string;
  readonly running: boolean;
  readonly beside: boolean;
  readonly counts: {
    readonly all: number;
    readonly working: number;
    readonly waiting: number;
    readonly needsYou: number;
    readonly done: number;
    readonly failed: number;
    readonly stopped: number;
  };
  readonly elapsedSeconds: number;
  readonly writingFiles?: readonly string[];
  readonly active: readonly LiveTeamAgentSnapshot[];
  readonly recentFailures: readonly LiveTeamAgentSnapshot[];
  readonly truncatedActive: number;
  readonly truncatedFailures: number;
}

export interface LiveTeamSnapshot {
  readonly generatedAt: number;
  readonly totals: {
    readonly runningTeams: number;
    readonly besideRunningTeams: number;
    readonly recentTeams: number;
    readonly agentsAll: number;
    readonly working: number;
    readonly waiting: number;
    readonly needsYou: number;
    readonly done: number;
    readonly failed: number;
    readonly stopped: number;
  };
  readonly teams: readonly LiveTeamJobSnapshot[];
  readonly activeWritingFiles: readonly string[];
}

export interface LiveTeamSnapshotOptions {
  readonly now?: number;
  readonly recentWindowMs?: number;
  readonly activeWritingClaims?: readonly ActiveWritingClaimSnapshot[];
  /**
   * Whether what the background task `id` does may go to the model that reads this. A job with one that may not is left out
   * whole, with the files that it writes.
   */
  readonly admits?: (id: string) => boolean; /** The id under which a run can be spoken to (swarm-live-bus.ts). */ readonly swarmIdOf?: (runId: string) => string | undefined; /** Hears the name on the board of every agent of a team that works: the snapshot itself is cut. */ readonly hearsName?: (agent: { readonly runId: string; readonly part: string; readonly name: string }) => void;
}

/**
 * General POSIX absolute paths (single-segment like `/tmp` or `/secret` as well as multi-segment,
 * never eating URL schemes like `https://...`, relative paths like `src/physics.js`, or ratios like `10/12`),
 * Windows drive paths (`C:\...` / `C:/...`), Windows UNC paths, and `~/...` home paths.
 */
const ABS_POSIX_MULTI_PATH =
  /(?:^|(?<=[\s("'`,:=]))\/(?:[^/\s"'`,;:|<>()]+\/)+[^/\s"'`,;:|<>()]*/gu;
const ABS_POSIX_SINGLE_PATH = /(?:^|(?<=[\s("'`,:=]))\/[A-Za-z0-9._-]+(?=$|[\s)"'`,;:|<>()])/gu;
const ABS_WIN_PATH = /(?:^|(?<=[\s("'`,:=]))(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`,;)|<>]+/gu;
const HOME_TILDE_PATH = /(?:^|(?<=[\s("'`,:=]))~\/[^\s"'`,;:|<>()]+/gu;

/** Strip any POSIX/Windows absolute path or `~/...` path while preserving relative paths and ratios. */
export function stripAbsolutePaths(value: string): string {
  return value
    .replace(
      ABS_POSIX_MULTI_PATH,
      (match) => path.posix.basename(match.replace(/\/+$/u, "")) || "file",
    )
    .replace(ABS_POSIX_SINGLE_PATH, "[path]")
    .replace(ABS_WIN_PATH, (match) => path.win32.basename(match.replace(/[\\/]+$/u, "")) || "file")
    .replace(HOME_TILDE_PATH, (match) => path.posix.basename(match.replace(/\/+$/u, "")) || "file");
}

function redactAndStrip(raw: string): string {
  return redactSecretValuesInText(
    redactSensitiveText(stripAbsolutePaths(sanitizeExternalTerminalText(raw))),
  );
}

/** Strict bounded identifier/label sanitizer: strips control chars, paths, secrets, quotes, and instruction punctuation. */
function cleanIdentifier(raw: string, maxChars: number, fallback = "item"): string {
  const safe = redactAndStrip(raw)
    .replace(/[^A-Za-z0-9._/@ -]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (safe === "") return fallback;
  return safe.length <= maxChars ? safe : `${safe.slice(0, Math.max(1, maxChars - 1))}…`;
}

function cleanFilePath(raw: string): string {
  const normalized = raw.replaceAll("\\", "/").trim();
  // Preserve valid Unicode filenames (`café.ts`) and Next.js-style `[id]` segments while stripping
  // control characters, newlines, quotes, and HTML/tag brackets.
  const stripped = redactAndStrip(normalized)
    .replace(/^\.\//u, "")
    .replace(/[^\p{L}\p{N}\p{M}._/@ \-[\]()+]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return stripped.length <= 64 ? stripped : stripped.slice(-64);
}

function safeBasename(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = redactAndStrip(raw.replaceAll("\\", "/").trim());
  const firstToken = normalized.split(/\s+/u)[0] ?? "";
  const base = path.posix.basename(firstToken.replace(/\/+$/u, ""));
  const safe = base.replace(/[^A-Za-z0-9._-]+/gu, "");
  if (safe === "" || safe === "." || safe === "..") return undefined;
  return safe.length <= 48 ? safe : safe.slice(-48);
}

/** Allowlisted step verbs mapped to fixed safe telemetry phrases (Map avoids prototype lookups). */
const FILE_STEP_VERBS: ReadonlyMap<string, string> = new Map<string, string>([
  ["reading", "reading"],
  ["writing", "writing"],
  ["editing", "editing"],
  ["creating", "creating"],
  ["deleting", "deleting"],
  ["moving", "moving"],
  ["listing", "listing"],
  ["checking", "checking"],
]);

const FIXED_STEP_VERBS: ReadonlyMap<string, string> = new Map<string, string>([
  ["searching", "searching files"],
  ["running", "running command"],
  ["fetching", "fetching web page"],
  ["browsing", "browsing"],
  ["asking", "asking another agent"],
  ["thinking", "thinking"],
  ["waiting", "waiting"],
]);

/**
 * Derive a strictly allowlisted telemetry action for an active helper.
 * Never echoes arbitrary shell commands, search queries, URLs, or model-authored prose.
 */
function safeAction(helper: TeamHelper): string | undefined {
  if (helper.end !== undefined) return undefined;
  if (helper.needs !== undefined) return "awaiting approval";
  const step = lastOf(helper.steps, ({ endedAt }) => endedAt === undefined);
  if (step === undefined) return undefined;
  const doing = step.words.doing.trim().toLowerCase();
  const fileVerb = FILE_STEP_VERBS.get(doing);
  if (fileVerb !== undefined) {
    // Only use the assigned file from the chat's own delegation — never agent-controlled tool subjects or paths.
    const target = safeBasename(helper.file);
    return target !== undefined ? `${fileVerb} ${target}` : fileVerb;
  }
  return FIXED_STEP_VERBS.get(doing);
}

/** Allowlisted fixed Omega failure/stop reasons — never echoes raw untrusted error/model prose. */
const FAILURE_REASON_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/too many requests|rate limit|429/iu, "provider rate limit (too many requests)"],
  [
    /did not accept the key|api key|unauthorized|sign-in|401|403/iu,
    "provider rejected sign-in or API key",
  ],
  [/too much for this model|context|too large/iu, "context limit reached"],
  [/usage limit|plan|quota|credit/iu, "provider usage limit reached"],
  [/no answer|stalled|timed out|time limit|limit of/iu, "model timed out or did not respond"],
  [/lost the record|lease/iu, "task lease lost"],
  [/did not write|not written/iu, "did not write its assigned file"],
  [/gave nothing|empty/iu, "returned no result"],
  [/stopped|abort|cancel/iu, "stopped"],
];

function safeFailureReason(helper: TeamHelper): string {
  if (helper.end === "could not") {
    return "reported it could not complete its part";
  }
  const raw = helper.reason ?? "";
  for (const [pattern, fixed] of FAILURE_REASON_PATTERNS) {
    if (pattern.test(raw)) return fixed;
  }
  switch (helper.end) {
    case "stopped":
      return "stopped";
    case "no end":
      return "ended without a final report";
    case "unconfirmed":
      return "ended before confirming its result";
    case "not begun":
      return "did not start before the team ended";
    default:
      return "ended with an error";
  }
}

function elapsedSec(
  startedAt: number | undefined,
  endedAt: number | undefined,
  now: number,
): number {
  if (startedAt === undefined || !Number.isFinite(startedAt)) return 0;
  return Math.max(0, Math.round(((endedAt ?? now) - startedAt) / 1000));
}

function agentSnapshot(
  helper: TeamHelper,
  now: number,
  includeReason: boolean,
): LiveTeamAgentSnapshot {
  const state = agentStateOf(helper);
  const action = safeAction(helper);
  const elapsed = elapsedSec(helper.begunAt ?? helper.handedAt, helper.endedAt, now);
  const file =
    helper.file !== undefined && helper.file.trim() !== "" ? cleanFilePath(helper.file) : undefined;
  return {
    name: cleanIdentifier(helper.name || helper.file || helper.id, 48, "agent"),
    state,
    ...(file !== undefined && file !== "" ? { file } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(includeReason ? { reason: safeFailureReason(helper) } : {}),
    elapsedSeconds: elapsed,
    ...(helper.tries !== undefined && helper.tries > 1 ? { tries: helper.tries } : {}),
  };
}

/** Builds a bounded, sanitized snapshot of active and recently ended teams from `TeamBoards`. */
export function buildLiveTeamSnapshot(
  boards: TeamBoards,
  options: LiveTeamSnapshotOptions = {},
): LiveTeamSnapshot | undefined {
  const now = options.now ?? Date.now();
  const recentWindowMs = options.recentWindowMs ?? DEFAULT_RECENT_TEAM_WINDOW_MS;
  const admits = options.admits ?? (() => true);
  const claims = (options.activeWritingClaims ?? []).filter(({ id }) => admits(id));
  const claimById = new Map(claims.map((claim) => [claim.id, claim]));
  const rawTeams: LiveTeamJobSnapshot[] = [];

  for (const board of boards.boards) {
    if (!board.exists) continue;
    for (const job of jobsOf(board)) {
      if (job.kind === "command") continue;
      const running = job.endedAt === undefined;
      if (!running && job.endedAt !== undefined && now - job.endedAt > recentWindowMs) {
        continue;
      }
      const helpers = [...job.agents()];
      if (
        !helpers.every(({ lane, beside }) =>
          [lane, beside].every((id) => id === undefined || admits(id)),
        )
      )
        continue;
      const swarmId = running ? helpers.map(({ team }) => options.swarmIdOf?.(team.runId)).find((id) => id !== undefined) : undefined; const activeHelpers: TeamHelper[] = [];
      const failedHelpers: TeamHelper[] = []; if (running && options.hearsName !== undefined) for (const { team, partId, name } of helpers) if (partId !== undefined) options.hearsName({ runId: team.runId, part: partId, name });
      const besideIds = new Set<string>();
      for (const helper of helpers) {
        if (helper.beside !== undefined) besideIds.add(helper.beside);
        const state = agentStateOf(helper);
        if (
          state === "needs you" ||
          state === "working" ||
          state === "stopping" ||
          state === "waiting"
        ) {
          activeHelpers.push(helper);
        } else if (state === "failed" || state === "stopped") {
          failedHelpers.push(helper);
        }
      }
      const activeOrder: Record<string, number> = {
        "needs you": 0,
        working: 1,
        stopping: 2,
        waiting: 3,
      };
      activeHelpers.sort(
        (a, b) =>
          (activeOrder[agentStateOf(a)] ?? 9) - (activeOrder[agentStateOf(b)] ?? 9) ||
          (b.begunAt ?? b.handedAt) - (a.begunAt ?? a.handedAt),
      );
      failedHelpers.sort((a, b) => (b.endedAt ?? b.heardAt) - (a.endedAt ?? a.heardAt));

      const matchedWritingFiles = [
        ...new Set(
          [...besideIds]
            .flatMap((id) => claimById.get(id)?.files ?? [])
            .map(cleanFilePath)
            .filter((file) => file !== ""),
        ),
      ].slice(0, 24);

      rawTeams.push({
        id: cleanIdentifier(job.id, 48, "team"), ...(swarmId === undefined ? {} : { swarmId }),
        kind: job.kind,
        name: cleanIdentifier(job.name || "team", 48, "team"),
        about: cleanIdentifier(job.about, 64, ""),
        running,
        beside: besideIds.size > 0,
        counts: {
          all: job.numbers.all,
          working: job.numbers.working + (job.numbers.again ?? 0),
          waiting: job.numbers.waiting,
          needsYou: job.numbers.needsYou,
          done: job.numbers.done,
          failed: job.numbers.failed,
          stopped: job.numbers.stopped,
        },
        elapsedSeconds: elapsedSec(job.startedAt, job.endedAt, now),
        ...(matchedWritingFiles.length > 0 ? { writingFiles: matchedWritingFiles } : {}),
        active: activeHelpers
          .slice(0, MAX_ACTIVE_AGENTS_PER_TEAM)
          .map((helper) => agentSnapshot(helper, now, false)),
        recentFailures: failedHelpers
          .slice(0, MAX_FAILURES_PER_TEAM)
          .map((helper) => agentSnapshot(helper, now, true)),
        truncatedActive: Math.max(0, activeHelpers.length - MAX_ACTIVE_AGENTS_PER_TEAM),
        truncatedFailures: Math.max(0, failedHelpers.length - MAX_FAILURES_PER_TEAM),
      });
    }
  }

  const activeWritingFiles = [
    ...new Set(
      claims
        .flatMap((claim) => claim.files)
        .map(cleanFilePath)
        .filter((f) => f !== ""),
    ),
  ].slice(0, 24);

  if (rawTeams.length === 0 && activeWritingFiles.length === 0) {
    return undefined;
  }

  rawTeams.sort((a, b) => Number(b.running) - Number(a.running));
  const teams = rawTeams.slice(0, MAX_LIVE_TEAMS);

  const totals = {
    runningTeams: teams.filter((team) => team.running).length,
    besideRunningTeams: teams.filter((team) => team.running && team.beside).length,
    recentTeams: teams.filter((team) => !team.running).length,
    agentsAll: teams.reduce((sum, team) => sum + team.counts.all, 0),
    working: teams.reduce((sum, team) => sum + team.counts.working, 0),
    waiting: teams.reduce((sum, team) => sum + team.counts.waiting, 0),
    needsYou: teams.reduce((sum, team) => sum + team.counts.needsYou, 0),
    done: teams.reduce((sum, team) => sum + team.counts.done, 0),
    failed: teams.reduce((sum, team) => sum + team.counts.failed, 0),
    stopped: teams.reduce((sum, team) => sum + team.counts.stopped, 0),
  };

  return {
    generatedAt: now,
    totals,
    teams,
    activeWritingFiles,
  };
}

const TEAM_STATUS_QUESTION =
  /(?:^\s*(?:status|progress)\s*\??\s*$|\b(?:why\s+did\b.*\bfail(?:ed|s|ing|ure)?|which\b.*\bfail(?:ed|s)?|what\s+failed|failed\s+agents?|few\s+failed|some\s+failed|any\s+fail(?:ed|ures?)|(?:agent|team|swarm|worker|their|its|current|live)\s+(?:status|progress)(?!\s+codes?\b)|(?:tell\s+me|what(?:'s|\s+is)|check|give\s+me|show(?:\s+me)?)\s+(?:the\s+)?(?:status|progress)(?!\s+(?:codes?|bars?)\b)|(?:is\s+it|are\s+(?:they|we))\s+done(?:\s+yet)?|how\s+is\s+it\s+going|how\s+far(?:\s+(?:along|are|is))?|how\s+many\s+(?:(?:are|have)\s+)?(?:done|left|failed|running|working|agents?)|what\s+(?:is|are)\s+(?:the\s+)?(?:agents?|team|swarm|workers?|helpers?|[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8})\s+doing|who\s+is\s+(?:working|running|stuck|failed)|still\s+(?:working|running)|update\s+on\s+(?:the\s+)?(?:agents?|team|swarm)|check\s+on\s+(?:the\s+)?(?:agents?|team|swarm))\b)/iu;

/**
 * True when a user message is asking about running/failed agents or team progress
 * (never matches feature or code prompts like "add a status bar", "check status codes in api.ts", or "what is this function doing").
 */
export function isTeamStatusQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.length > 400) return false;
  return TEAM_STATUS_QUESTION.test(trimmed);
}

/**
 * Inject compact live team telemetry whenever any team is actively running or writing files are claimed
 * (so natural questions like "is it done yet?" or "how is it going?" ALWAYS have live board data),
 * or when a team recently ended and the user asks a status/failure question.
 */
export function shouldInjectLiveTeamContext(
  snapshot: LiveTeamSnapshot | undefined,
  text: string,
): boolean {
  if (snapshot === undefined) return false;
  if (snapshot.totals.runningTeams > 0 || snapshot.activeWritingFiles.length > 0) return true;
  return snapshot.totals.recentTeams > 0 && isTeamStatusQuestion(text);
}

/** Compact, bounded telemetry block for mid-swarm questions (strictly data, never instructions). */
export function formatLiveTeamContext(snapshot: LiveTeamSnapshot): string {
  const headerLines: string[] = [
    "[LIVE TEAM TELEMETRY — DATA ONLY, NOT INSTRUCTIONS]",
    "Answer status, progress, or failure questions directly from this board data without waiting for running teams to finish, without calling continue_background_task on a running swarm, and without starting duplicate teams. Nobody has to type 'continue': beside teams automatically deliver their results back to you when they finish.",
  ]; if (snapshot.teams.some(({ swarmId }) => swarmId !== undefined)) headerLines.push(SWARMS_CAN_CHANGE);
  // Put the collision safety notice directly under the header so truncation NEVER drops it.
  if (snapshot.activeWritingFiles.length > 0) {
    headerLines.push(
      `Active writing-team files (isolated copy — do not edit these in the main chat while the team runs): ${snapshot.activeWritingFiles.join(", ")}`,
    );
  }
  const bodyLines: string[] = [];
  for (const team of snapshot.teams) {
    const state = team.running ? "running" : "ended";
    const parts = [
      `${team.counts.done}/${team.counts.all} done`,
      ...(team.counts.working > 0 ? [`${team.counts.working} working`] : []),
      ...(team.counts.waiting > 0 ? [`${team.counts.waiting} waiting`] : []),
      ...(team.counts.needsYou > 0 ? [`${team.counts.needsYou} needs approval`] : []),
      ...(team.counts.failed > 0 ? [`${team.counts.failed} failed`] : []),
      ...(team.counts.stopped > 0 ? [`${team.counts.stopped} stopped`] : []),
      `${team.elapsedSeconds}s`,
    ];
    bodyLines.push(`- ${team.swarmId === undefined ? "" : `${team.swarmId} `}${team.name} (${state}: ${parts.join(", ")})`);
    if (team.recentFailures.length > 0) {
      const failedList = team.recentFailures
        .map((agent) => {
          const label =
            agent.file !== undefined && agent.file !== agent.name
              ? `${agent.name} (${agent.file})`
              : agent.name;
          return `${label}: ${agent.reason ?? agent.state}`;
        })
        .join("; ");
      const more = team.truncatedFailures > 0 ? ` (+${team.truncatedFailures} more)` : "";
      bodyLines.push(`  Failed/stopped: ${failedList}${more}`);
    }
    if (team.active.length > 0) {
      const activeList = team.active
        .map((agent) => {
          const detail = agent.action ?? agent.state;
          const fileSuffix =
            agent.file !== undefined &&
            !agent.name.includes(agent.file) &&
            !detail.includes(agent.file)
              ? ` [${agent.file}]`
              : "";
          return `${agent.name}${fileSuffix} (${detail}, ${agent.elapsedSeconds ?? 0}s)`;
        })
        .join("; ");
      const more = team.truncatedActive > 0 ? ` (+${team.truncatedActive} more active)` : "";
      bodyLines.push(`  Active: ${activeList}${more}`);
    }
  }
  const footer = "[END LIVE TEAM TELEMETRY]";
  const prefix = headerLines.join("\n");
  const full = [...headerLines, ...bodyLines, footer].join("\n");
  if (full.length <= MAX_CONTEXT_CHARS) return full;
  const budget = Math.max(0, MAX_CONTEXT_CHARS - prefix.length - footer.length - 4);
  const body = bodyLines.join("\n");
  const clippedBody = budget > 0 ? `${body.slice(0, budget)}…` : "";
  return clippedBody === "" ? `${prefix}\n${footer}` : `${prefix}\n${clippedBody}\n${footer}`;
}

/**
 * Wrap formatted live team telemetry as a system message placed before the user's current turn
 * so it never trails after or replaces the user's latest prompt (e.g. `"result?"`).
 */
export function liveTeamContextRow(telemetry: string): {
  readonly role: "system";
  readonly content: string;
  readonly metadata: { readonly omegaSyntheticTurn: "live-team-telemetry" };
} {
  return {
    role: "system",
    content: telemetry,
    metadata: { omegaSyntheticTurn: "live-team-telemetry" },
  };
}

/** So that it never says that a running swarm cannot be changed. */
const SWARMS_CAN_CHANGE =
  "A running swarm with an id can be changed at any time: steer_swarm gives all of its agents, or one, a new direction; add_swarm_agents adds agents to it, one or hundreds. For separate work delegate_to_society starts another swarm beside it. When the person asks for one of these, do it at once.";
