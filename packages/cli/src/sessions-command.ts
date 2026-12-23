/**
 * `omega sessions`: local chat sessions from the command line.
 *
 *   omega sessions import --from claude-code|codex  bring another coding-agent CLI's local history in as
 *                                                   resumable Omega chat sessions (read-only on its files)
 *   omega sessions --live                           the chat sessions running on this machine, with state,
 *                                                   cost and pending approvals
 */
import { homedir } from "node:os";
import { ownField } from "./own-fields.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { resolveChatUserId, resolveProjectId } from "./chat/agent-runtime.js";
import { parseChatUserId } from "./chat/chat-user-id.js"; import { loadChatConfig } from "./chat/config.js";
import { formatLiveSessions, listLiveSessions, sessionsOpenElsewhere } from "./chat/live-sessions.js";
import { chatSessionPromptLines, chatSessionsFullyErased, listChatSessionRecords, eraseChatSessions, unreadableChatSessionFiles } from "./chat-session-erasure.js"; import { deletionLeftovers, stillThereLines } from "./chat/deletion-leftovers.js"; import { resolveMemoryStorePath } from "./chat/memory-store-path.js";
import { storableSessionName } from "./chat/session-name.js"; import { sessionIsOfProject, sessionProjectRef } from "./chat/session-project.js"; import { openChatSessionStore, restoreTranscript, resolveSessionStorePath } from "./chat/session-controls.js";
import { withConfiguredChatStateDirectory } from "./chat/state-directory.js";
import { tuiInputHistoryFilePath } from "./chat/tui/input-history-store.js";
import {
  SESSION_IMPORT_SOURCES,
  formatSessionImportResult,
  importForeignSessions,
  isSessionImportSource,
  scanForeignSessions,
  type SessionImportSource
} from "./chat/session-import.js";

export const SESSIONS_COMMAND_USAGE = [
  "omega sessions import --from claude-code|codex [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]",
  "omega sessions rm <session-id> --confirm [--user <id>] [--workspace <dir>] [--json]",
  "omega sessions --live [--json]"
];

export interface SessionsCommandIo {
  readonly stdout?: { write(text: string): unknown };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly workspace?: string;
  readonly home?: string;
}

const SOURCE_LABELS: Readonly<Record<SessionImportSource, string>> = { "claude-code": "Claude Code", codex: "Codex" };

export function sessionsHelpText(): string {
  return [
    "omega sessions: local chat sessions",
    "",
    "Usage:",
    ...SESSIONS_COMMAND_USAGE.map((line) => `  ${line}`),
    "",
    "import  Reads the other CLI's local session files (never changes them) and saves each conversation as an",
    "        Omega chat session in this folder. By default only sessions that ran in this folder are imported;",
    "        --all imports every session. --dry-run shows what would be imported. Re-running is safe: imported",
    "        sessions are skipped, and a session you continued in Omega is never overwritten.",
    "        Open an imported session with omega chat --session <id>, or /sessions then /resume <n> in chat.",
    "rm      Permanently removes one saved chat session and its prompts from input history. Requires --confirm.",
    "        A session that is open in a running chat is refused. --user names whose session it is, when",
    "        several people have one of that name.",
    "--live  Lists the omega chat sessions running on this machine: state, cost so far, pending approvals,",
    "        session id and folder. In chat, /sessions live shows the same list.",
    ""
  ].join("\n");
}

export async function sessionsCommand(args: readonly string[], io: SessionsCommandIo = {}): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const json = args.includes("--json");
  if (args.length === 0 || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    out.write(sessionsHelpText());
    return 0;
  }
  const [first, ...rest] = args;
  if (first === "--live" || first === "live") {
    const extras = rest.filter((arg) => arg !== "--json");
    if (extras.length > 0) {
      return usageError(err, `omega sessions --live takes only --json (got ${extras.join(" ")}).`);
    }
    const entries = listLiveSessions({ env });
    out.write(json ? `${JSON.stringify({ liveSessions: entries })}\n` : formatLiveSessions(entries));
    return 0;
  }
  if (first === "import") {
    return runImport(rest, { out, err, env, json, io });
  }
  if (first === "rm" || first === "delete") {
    return runRemove(rest, { out, err, env, json, io });
  }
  return usageError(err, `Unknown omega sessions subcommand: ${first}.`);
}

/** The environment with the state directory the chat of this folder uses, so these commands open the same store. */
function chatStateEnv(workspaceRoot: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withConfiguredChatStateDirectory({ env }, workspaceRoot, loadChatConfig(workspaceRoot, env).stateDir).env;
}

async function runImport(
  args: readonly string[],
  ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }
): Promise<number> {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json" || arg === "--all" || arg === "--dry-run") {
      switches.add(arg);
      continue;
    }
    if (arg === "--from" || arg === "--home" || arg === "--workspace") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return usageError(ctx.err, `${arg} needs a value.`);
      }
      values.set(arg, value);
      index += 1;
      continue;
    }
    const eq = /^(--from|--home|--workspace)=(.+)$/.exec(arg);
    if (eq !== null) {
      values.set(eq[1]!, eq[2]!);
      continue;
    }
    return usageError(ctx.err, `Unknown option for omega sessions import: ${arg}.`);
  }
  const from = values.get("--from");
  if (!isSessionImportSource(from)) {
    return usageError(ctx.err, from === undefined
      ? `omega sessions import needs --from ${SESSION_IMPORT_SOURCES.join("|")}.`
      : `omega sessions import cannot read "${from}". It reads: ${SESSION_IMPORT_SOURCES.join(", ")}.`);
  }
  const workspaceRoot = path.resolve(values.get("--workspace") ?? ctx.io.workspace ?? process.cwd());
  const homeFlag = values.get("--home");
  const home = homeFlag !== undefined ? path.resolve(homeFlag) : ctx.io.home ?? homedir();
  const scan = scanForeignSessions(from, { home, homeExplicit: homeFlag !== undefined || ctx.io.home !== undefined, env: ctx.env });
  const chatArgs: string[] = [];
  const store = openChatSessionStore(chatArgs, workspaceRoot, {}, chatStateEnv(workspaceRoot, ctx.env));
  const userId = resolveChatUserId(chatArgs);
  const result = await importForeignSessions({
    source: from,
    scan,
    store,
    projectId: resolveProjectId(chatArgs, workspaceRoot),
    workspaceRoot,
    all: switches.has("--all"),
    dryRun: switches.has("--dry-run"),
    ...(userId !== undefined ? { userId } : {})
  });
  if (ctx.json) {
    ctx.out.write(`${JSON.stringify({ sessionsImport: { ...result, workspace: workspaceRoot } })}\n`);
  } else {
    ctx.out.write(formatSessionImportResult(result, SOURCE_LABELS[from]));
  }
  return result.landed.some((row) => row.outcome === "failed") ? 1 : 0;
}

async function runRemove(
  args: readonly string[],
  ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }
): Promise<number> {
  const values: string[] = [];
  let confirmed = false;
  let workspace: string | undefined, userArgs: readonly string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--user") {
      userArgs = [arg, args[++index] ?? ""];
      const parsed = parseChatUserId(userArgs);
      if (!parsed.ok) return usageError(ctx.err, `${parsed.refusal.cause} Nothing was erased.`);
      continue;
    }
    if (arg === "--confirm") {
      confirmed = true;
      continue;
    }
    if (arg === "--workspace") {
      workspace = args[++index];
      if (workspace === undefined || workspace.startsWith("--")) return usageError(ctx.err, "omega sessions rm --workspace needs a directory.");
      continue;
    }
    if (arg.startsWith("--")) return usageError(ctx.err, `Unknown option for omega sessions rm: ${arg}.`);
    values.push(arg);
  }
  if (values.length !== 1) return usageError(ctx.err, "omega sessions rm needs exactly one <session-id>.");
  if (!confirmed) return usageError(ctx.err, "omega sessions rm requires --confirm. Nothing was erased.");
  const workspaceRoot = path.resolve(workspace ?? ctx.io.workspace ?? process.cwd());
  const sessionId = storableSessionName(values[0]!);
  const storePath = resolveSessionStorePath([], workspaceRoot, chatStateEnv(workspaceRoot, ctx.env));
  const projectId = resolveProjectId([], workspaceRoot);
  const userId = resolveChatUserId(userArgs);
  const named = (await listChatSessionRecords(storePath)).filter((record) =>
    record.metadata?.chatSessionId === sessionId &&
    (userId === undefined || ownField(record.metadata, "userId") === userId)
  );
  // A chat started with `--project` saves its session here under that project. The folder's own project goes first.
  const own = named.filter((record) => sessionIsOfProject(record, projectId));
  const projects = [...new Set(named.map(sessionProjectRef))];
  if (own.length === 0 && projects.length > 1) {
    const names = projects.map((project) => String(named.find((record) => sessionProjectRef(record) === project)!.metadata?.projectId)).sort();
    const body = { ok: false, sessionId, reason: "ambiguous_project" as const, projects: names };
    ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: body })}\n` : `session ${sessionId} is saved in ${names.length} projects here: ${names.join(", ")}. Nothing was erased. Delete it with /delete in a chat started with --project <project> --session ${sessionId}.\n`);
    return 1;
  }
  const inProject = own.length > 0 ? own : named, userOf = (record: (typeof named)[number]) => ownField(record.metadata ?? {}, "userId");
  // Several people can have a session of that name. Without `--user` it is the one of a chat with no user.
  const nameless = userId === undefined ? inProject.filter((record) => userOf(record) === undefined) : [];
  const users = [...new Set(inProject.map((record) => String(userOf(record))))].sort();
  if (userId === undefined && nameless.length === 0 && users.length > 1) {
    const next = users.map((user) => ["omega sessions rm", shellWord(sessionId), "--confirm --user", shellWord(user), ...(workspace === undefined ? [] : ["--workspace", shellWord(workspace)])].join(" "));
    const body = { ok: false, sessionId, reason: "ambiguous_user" as const, users, next };
    ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: body })}\n` : `session ${sessionId} is saved for ${users.length} users here: ${users.join(", ")}. Nothing was erased. To erase the session of one of them:\n${next.map((line) => `  ${line}\n`).join("")}`);
    return 1;
  }
  const records = nameless.length > 0 ? nameless : inProject;
  if (records.length === 0) {
    const unreadable = await unreadableChatSessionFiles(storePath);
    const body = { ok: false, sessionId, reason: "not_found" as const, ...(unreadable.length > 0 ? { unreadable } : {}) };
    ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: body })}\n` : `session ${sessionId} was not found${unreadable.length > 0 ? `, but these saved session files could not be read: ${unreadable.join(", ")}. Nothing was erased.` : ""}\n`);
    return 1;
  }
  const open = sessionsOpenElsewhere({ env: ctx.env }).get(sessionId);
  if (open !== undefined) {
    const body = { ok: false, sessionId, reason: "open_in_a_chat" as const, pid: open.pid };
    ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: body })}\n` : `session ${sessionId} is open in a running chat (pid ${open.pid}, ${open.workspace}). Close that chat first. Nothing was erased.\n`);
    return 1;
  }
  const receiptDir = path.join(path.dirname(storePath), "erase-receipts");
  await mkdir(receiptDir, { recursive: true });
  const receipts = await eraseChatSessions(storePath, records, receiptDir, { reason: "session deletion", requestedBy: "omega sessions rm", env: ctx.env });
  const memoryFile = resolveMemoryStorePath([], workspaceRoot, chatStateEnv(workspaceRoot, ctx.env));
  // Of the person whose session it was, also when no `--user` named one.
  const leftovers = [...new Set([...new Set(records.map(userOf))].flatMap((user) => deletionLeftovers({ sessionNames: [sessionId], workspaceRoot, env: ctx.env, memoryFile, ...(typeof user === "string" ? { userId: user } : {}) })))];
  const keptForUsers = nameless.length === 0 ? [] : [...new Set(inProject.map(userOf).filter((user) => typeof user === "string"))].sort();
  const { promptsKept, promptsUnattributed } = receipts[0]!;
  const receipt = {
    ok: chatSessionsFullyErased(receipts),
    sessionId,
    removed: receipts.length,
    verified: receipts.filter((row) => row.verified).length,
    ...(promptsKept === true ? { promptsKept } : {}),
    ...(promptsUnattributed !== undefined ? { promptsUnattributed } : {}),
    ...(leftovers.length > 0 ? { stillThere: leftovers } : {}),
    ...(keptForUsers.length > 0 ? { keptForUsers } : {})
  };
  ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: receipt })}\n` : `deleted session ${sessionId} · ${receipt.verified}/${receipt.removed} verified\n${[...chatSessionPromptLines(receipts, tuiInputHistoryFilePath(ctx.env)), ...stillThereLines(leftovers).map((line) => line.trim()), ...(keptForUsers.length > 0 ? [`Kept the session of that name of: ${keptForUsers.join(", ")}. --user <name> erases one.`] : [])].map((line) => `${line}\n`).join("")}`);
  return receipt.ok ? 0 : 1;
}

/** `word` as a shell takes it: quoted when it holds more than plain characters. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./~-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function usageError(err: { write(text: string): unknown }, message: string): number {
  err.write(`${message}\n${SESSIONS_COMMAND_USAGE.map((line) => `  ${line}`).join("\n")}\n`);
  return 2;
}
