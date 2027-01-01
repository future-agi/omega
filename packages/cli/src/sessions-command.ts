/**
 * `omega sessions`: local chat sessions from the command line.
 *
 *   omega sessions import --from claude-code|codex  bring another coding-agent CLI's local history in as
 *                                                   resumable Omega chat sessions (read-only on its files)
 *   omega sessions rm <session-id> --confirm        delete one saved chat, with what `/delete` takes in a chat
 *   omega sessions --live                           the chat sessions running on this machine, with state,
 *                                                   cost and pending approvals
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { resolveChatUserId, resolveProjectId } from "./chat/agent-runtime.js";
import { formatLiveSessions, listLiveSessions, liveSessionListing, sendLiveSessionMessage, type LiveSessionEntry } from "./chat/live-sessions.js";
import { omegaToolCallContext, processAncestry, type ProcessEntry } from "./chat/tool-call-ancestry.js";
import { openChatSessionStore } from "./chat/session-controls.js";
import {
  SESSION_IMPORT_SOURCES,
  formatSessionImportResult,
  formatShortenedSessions,
  importForeignSessions,
  isSessionImportSource,
  scanForeignSessions,
  type SessionImportSource
} from "./chat/session-import.js";

export const SESSIONS_COMMAND_USAGE = [
  "omega sessions import --from claude-code|codex [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]",
  "omega sessions rm <session-id> --confirm [--user <id>] [--workspace <dir>] [--json]",
  "omega sessions --live [--json]",
  "omega sessions inspect <session-id> [--workspace <dir>] [--json]",
  "omega sessions message <session-id> --text <message> [--workspace <dir>] [--json]"
];

export interface SessionsCommandIo {
  readonly stdout?: { write(text: string): unknown };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly workspace?: string;
  readonly home?: string;
  /** Test seam: the processes above this one (tool-call-ancestry.ts). */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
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
    "rm      Deletes one saved chat of this folder for good, as /delete does in a chat: its messages, the background",
    "        tasks it finished, the records of its past turns and what memory kept of it. What you asked Omega to",
    "        remember and the files it made stay. It needs --confirm, and a chat that is open is refused. --user",
    "        names whose chat it is when several people have one of that name.",
    "--live  Lists the omega chat sessions running on this machine: state, cost so far, pending approvals,",
    "        session id and folder. In chat, /sessions live shows the same list.",
    "inspect  Shows the latest prompt and reply for one running session (only when it opted into messaging).",
    "message  Sends a prompt to an opted-in session in the same workspace; it becomes that chat's next turn.",
    "         Start the receiver with omega chat --session-messaging. Messages use its normal approval rules.",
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
    out.write(json ? `${JSON.stringify({ liveSessions: entries.map(liveSessionListing) })}\n` : formatLiveSessions(entries));
    return 0;
  }
  if (first === "import") {
    return runImport(rest, { out, err, env, json, io });
  }
  if (first === "rm" || first === "delete") {
    return runRemove(rest, { out, err, env, json, io });
  }
  if (first === "inspect") {
    return runInspect(rest, { out, err, env, json, io });
  }
  if (first === "message" || first === "send") {
    return runMessage(rest, { out, err, env, json, io });
  }
  return usageError(err, `Unknown omega sessions subcommand: ${first}.`);
}

function parseSessionTarget(args: readonly string[], command: string, defaultWorkspace = process.cwd()): { readonly id?: string; readonly text?: string; readonly workspace: string; readonly error?: string } {
  let id: string | undefined;
  let text: string | undefined;
  let workspace: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--workspace" || arg === "--text") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) return { workspace: defaultWorkspace, error: `${arg} needs a value.` };
      if (arg === "--workspace") workspace = value; else text = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--workspace=")) { workspace = arg.slice("--workspace=".length); continue; }
    if (arg.startsWith("--text=")) { text = arg.slice("--text=".length); continue; }
    if (arg.startsWith("--")) return { workspace: workspace ?? defaultWorkspace, error: `Unknown option: ${arg}` };
    if (id === undefined) id = arg;
    else return { workspace: workspace ?? defaultWorkspace, error: `Unexpected argument: ${arg}` };
  }
  if (id === undefined) return { workspace: workspace ?? defaultWorkspace, error: `omega sessions ${command} needs a session id.` };
  if (command === "message" && text === undefined) return { id, workspace: workspace ?? defaultWorkspace, error: "omega sessions message needs --text <message>." };
  return { id, ...(text !== undefined ? { text } : {}), workspace: workspace ?? defaultWorkspace };
}

function findSession(entries: readonly LiveSessionEntry[], id: string, workspace: string): LiveSessionEntry | undefined {
  const root = path.resolve(workspace);
  return entries.find((entry) => entry.sessionId === id && path.resolve(entry.workspace) === root);
}

/**
 * Under an Omega tool call (a model's own shell) the target must live in the caller's own workspace: `--workspace`
 * cannot point a model at chats elsewhere. The same check `omega permissions trust-directory` makes.
 */
function toolCallWorkspaceRefusal(parsed: { readonly workspace: string }, ctx: { readonly env: NodeJS.ProcessEnv; readonly io: SessionsCommandIo }): string | undefined {
  const own = path.resolve(ctx.io.workspace ?? process.cwd());
  if (path.resolve(parsed.workspace) === own) return undefined;
  const underToolCall = omegaToolCallContext(ctx.env, (ctx.io.ancestry ?? processAncestry)());
  return underToolCall === undefined ? undefined : `Running under an Omega tool call (${underToolCall}), so only chats in ${own} can be reached; --workspace is for your own terminal.`;
}

async function runInspect(args: readonly string[], ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }): Promise<number> {
  const parsed = parseSessionTarget(args, "inspect", ctx.io.workspace ?? process.cwd());
  if (parsed.error !== undefined || parsed.id === undefined) return usageError(ctx.err, parsed.error ?? "Invalid session.");
  const refusal = toolCallWorkspaceRefusal(parsed, ctx);
  if (refusal !== undefined) return usageError(ctx.err, refusal);
  const entry = findSession(listLiveSessions({ env: ctx.env }), parsed.id, parsed.workspace);
  if (entry === undefined) return usageError(ctx.err, `Running session not found in ${path.resolve(parsed.workspace)}: ${parsed.id}`);
  if (entry.messaging !== true) return usageError(ctx.err, `Session ${parsed.id} has not opted in; restart it with omega chat --session-messaging.`);
  if (ctx.json) {
    ctx.out.write(`${JSON.stringify({ liveSession: entry })}\n`);
  } else {
    ctx.out.write(`Session ${entry.sessionId} (${entry.workspace})\n\nLatest prompt:\n${entry.lastPrompt ?? "(none)"}\n\nLatest reply:\n${entry.lastReply ?? "(none)"}\n`);
  }
  return 0;
}

async function runMessage(args: readonly string[], ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }): Promise<number> {
  const parsed = parseSessionTarget(args, "message", ctx.io.workspace ?? process.cwd());
  if (parsed.error !== undefined || parsed.id === undefined || parsed.text === undefined) return usageError(ctx.err, parsed.error ?? "Invalid message.");
  const refusal = toolCallWorkspaceRefusal(parsed, ctx);
  if (refusal !== undefined) return usageError(ctx.err, refusal);
  const entry = findSession(listLiveSessions({ env: ctx.env }), parsed.id, parsed.workspace);
  if (entry === undefined) return usageError(ctx.err, `Running session not found in ${path.resolve(parsed.workspace)}: ${parsed.id}`);
  try {
    const message = sendLiveSessionMessage({ target: entry, text: parsed.text, workspace: parsed.workspace, env: ctx.env });
    ctx.out.write(ctx.json ? `${JSON.stringify({ sent: message })}\n` : `Sent to ${message.toSessionId}.\n`);
    return 0;
  } catch (error) {
    return usageError(ctx.err, error instanceof Error ? error.message : String(error));
  }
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
  // Stdout and the exit code stay those of 1.9.0, which a script may read.
  if (homeFlag !== undefined && !existsSync(home)) ctx.err.write(`omega sessions import: the folder given with --home does not exist: ${home}\n`);
  const scan = scanForeignSessions(from, { home, homeExplicit: homeFlag !== undefined || ctx.io.home !== undefined, env: ctx.env });
  const chatArgs: string[] = [];
  const store = openChatSessionStore(chatArgs, workspaceRoot);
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
  const shortened = formatShortenedSessions(scan, result);
  if (shortened !== undefined) ctx.err.write(shortened);
  return result.landed.some((row) => row.outcome === "failed") ? 1 : 0;
}

function usageError(err: { write(text: string): unknown }, message: string): number {
  err.write(`${message}\n${SESSIONS_COMMAND_USAGE.map((line) => `  ${line}`).join("\n")}\n`);
  return 2;
}

// ---- omega sessions rm ----
import { mkdir } from "node:fs/promises";
import { InMemoryMemoryStore, type DurableRunRecord, type JsonObject } from "@omega/core";
import { chatSessionMatchesWithOutputs, chatSessionOwner, eraseChatSessions, linkedChatFiles, listChatSessionRecords, summarizeChatSessionErasure, tasksAtWorkWith, tasksAtWorkWords } from "./chat-session-erasure.js";
import { chatWordsLeftFields, chatWordsLeftText, eraseTurns, findChatWordsLeft, markErasedTurns, mayHoldErased, typedIn, type ErasedChatWords } from "./chat-words-left.js";
import { resolveMemoryStorePath } from "./chat/agent-runtime.js";
import { parseChatUserId } from "./chat/chat-user-id.js";
import { loadChatConfig } from "./chat/config.js";
import { brainWithoutDeletedChats, chatMemoryFields, forgetChat, savedChatMemoryLines, type ForgottenChat } from "./chat/deleted-chat-memory.js";
import { ONE_CHAT } from "./chat/deleted-chat-turns.js";
import { removeItsTasks, workOfItsTasks } from "./chat/deleted-saved-chat.js";
import { processIsGone } from "./chat/live-sessions.js";
import { nameSessionFiles } from "./chat/name-session-files.js";
import { projectOfChats } from "./chat/plans-of-user.js";
import { resolveSessionStorePath, wholeTranscript } from "./chat/session-controls.js";
import { LEGACY_CHAT_STATE_DIR_ENV, withConfiguredChatStateDirectory } from "./chat/state-directory.js";
import { sanitizeExternalTerminalText } from "./chat/terminal-text-sanitizer.js";
import { wordToCopy } from "./copy-line.js";
import { ownField, regExpTest } from "./own-fields.js";
import { openMemoryFile } from "./project-memory-store.js";
import { openSocietyBrain } from "./society/brain-store.js";

type RemoveContext = Parameters<typeof runImport>[1];

interface RemoveRequest {
  readonly sessionId: string;
  readonly userId?: string;
  readonly workspace: string;
}

function parseRemove(args: readonly string[], defaultWorkspace: string): RemoveRequest | string {
  let workspace = defaultWorkspace, userId: string | undefined, confirmed = false;
  const names: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const [arg, inline] = splitFlag(args[index]!);
    if (arg === "--json") continue;
    if (arg === "--confirm" && inline === undefined) { confirmed = true; continue; }
    if (arg === "--workspace" || arg === "--user") {
      const value = inline ?? args[(index += 1)];
      if (value === undefined || value === "" || value.startsWith("--")) return `omega sessions rm: ${arg} needs a value. Nothing was deleted.`;
      if (arg === "--workspace") { workspace = value; continue; }
      const user = parseChatUserId(["--user", value]);
      if (!user.ok) return `${user.refusal.cause} Nothing was deleted.`;
      userId = user.userId;
      continue;
    }
    if (arg.startsWith("--")) return `Unknown option for omega sessions rm: ${arg}. Nothing was deleted.`;
    names.push(args[index]!);
  }
  if (names.length !== 1) return "omega sessions rm needs exactly one <session-id>. Nothing was deleted.";
  if (!confirmed) return "omega sessions rm needs --confirm: a deleted chat cannot be brought back. Nothing was deleted.";
  return { sessionId: names[0]!, workspace: path.resolve(workspace), ...(userId === undefined ? {} : { userId }) };
}

function splitFlag(arg: string): readonly [string, string | undefined] {
  const at = arg.startsWith("--") ? arg.indexOf("=") : -1;
  return at === -1 ? [arg, undefined] : [arg.slice(0, at), arg.slice(at + 1)];
}

const shownName = (name: string): string => sanitizeExternalTerminalText(name).replace(/\s+/gu, " ").trim();
const projectOf = (record: DurableRunRecord): unknown => ownField(record.metadata ?? {}, "projectId") ?? ownField(record.input, "workspaceId");

/** Nothing was deleted: why, for a person and for `--json`. */
function notDeleted(ctx: RemoveContext, sessionId: string, reason: string, said: string, more: JsonObject = {}): number {
  ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: { ok: false, sessionId, reason, ...more } })}\n` : `Not deleted: ${said}\n`);
  return 1;
}

/**
 * `omega sessions rm <session-id> --confirm`: what `/delete <chat> confirm` does in a chat, for a chat that no window has open
 * (chat/session-lifecycle-surface.ts). The record of the chat goes too, so nothing is left to try again from: the past turns and what
 * memory kept go first, and a command that was stopped in between can be given again.
 */
async function runRemove(args: readonly string[], ctx: RemoveContext): Promise<number> {
  const asked = parseRemove(args, ctx.io.workspace ?? process.cwd());
  if (typeof asked === "string") return usageError(ctx.err, asked);
  const refusal = toolCallWorkspaceRefusal(asked, ctx);
  if (refusal !== undefined) return usageError(ctx.err, refusal);
  const { sessionId, workspace } = asked, name = shownName(sessionId), userAsked = ownField(asked, "userId");
  const { env } = withConfiguredChatStateDirectory({ env: ctx.env }, workspace, loadChatConfig(workspace, ctx.env).stateDir);
  const storePath = resolveSessionStorePath([], workspace, env), all = await listChatSessionRecords(storePath);
  const found = chosenRecords(all, asked, resolveProjectId([], workspace));
  if (found.length === 0) {
    const linked = await linkedChatFiles(storePath);
    return notDeleted(ctx, sessionId, "not_found", `there is no saved chat ${name}${userAsked === undefined ? "" : ` of ${shownName(userAsked)}`} in ${shownName(workspace)}.${linked.length === 0 ? "" : ` Not looked at, because they are symbolic links: ${linked.map(shownName).join(", ")}.`}`, linked.length === 0 ? {} : { linkedChatFiles: linked });
  }
  const projects = [...new Set(found.map(projectOf))].map((project) => String(project ?? "")).sort();
  if (projects.length > 1) return notDeleted(ctx, sessionId, "ambiguous_project", `chats named ${name} are saved in ${projects.length} projects here: ${projects.map(shownName).join(", ")}. Open the one you mean with omega chat --project <project>, and type /delete there.`, { projects });
  const users = [...new Set(found.map((record) => chatSessionOwner(record).userId))];
  if (users.length > 1) {
    const named = users.map((user) => user ?? "").sort();
    return notDeleted(ctx, sessionId, "ambiguous_user", `${users.length} people have a chat named ${name} here: ${named.map(shownName).join(", ")}. Name one with --user <id>.`, { users: named });
  }
  // The chats of every folder are together in the one that OMEGA_CHAT_STATE_DIR names. Elsewhere a name such as `main` is another chat's in another folder.
  const isShared = (ownField(ctx.env, LEGACY_CHAT_STATE_DIR_ENV) ?? "").trim() !== "" || regExpTest(ONE_CHAT, sessionId);
  const open = listLiveSessions({ env: ctx.env, prune: false }).find((entry) =>
    entry.sessionId === sessionId && entry.pid !== process.pid && !processIsGone(entry) && (isShared || folderBehind(entry.workspace) === folderBehind(workspace)));
  if (open !== undefined) return notDeleted(ctx, sessionId, "open_in_a_chat", `the chat ${name} is open in another window (process ${open.pid}, ${shownName(open.workspace)}). Type /delete confirm there, or close it first.`, { pid: open.pid });
  const atWork = await tasksAtWorkWith(storePath, found, env), working = tasksAtWorkWords(atWork, shownName);
  if (working !== undefined) return notDeleted(ctx, sessionId, "background_tasks_at_work", `${working.cause} ${working.next}`, { backgroundTasksAtWork: atWork.map(({ taskId }) => taskId) });
  const receiptDir = path.join(path.dirname(storePath), "erase-receipts");
  try {
    const matches = await chatSessionMatchesWithOutputs(storePath, found);
    if (typeof matches === "string") return notDeleted(ctx, sessionId, "store_is_a_link", `the ${matches}`);
    await mkdir(receiptDir, { recursive: true });
    nameSessionFiles([sessionId], projectOfChats(storePath), storePath); // only the chat says whose a plan of an earlier release is
  } catch (error) {
    return notDeleted(ctx, sessionId, "store_not_writable", `the folder of the saved chats could not be changed (${shownName(whyOf(error))}).`);
  }
  return await removeChat({ sessionId, workspace, env, storePath, receiptDir, records: found, others: all.filter((record) => !found.includes(record)), userId: users[0] }, ctx);
}

/** One folder can have two paths: a window that was opened through a link names the other one. */
function folderBehind(folder: string): string {
  try { return realpathSync(folder); } catch { return path.resolve(folder); }
}

/** The saved chats that are meant. Of several projects the folder's own goes first; without `--user`, the chat of nobody in particular. */
function chosenRecords(all: readonly DurableRunRecord[], asked: RemoveRequest, projectId: string): readonly DurableRunRecord[] {
  const userId = ownField(asked, "userId");
  const named = all.filter((record) => {
    const of = chatSessionOwner(record);
    return of.sessionId === asked.sessionId && (userId === undefined || of.userId === userId);
  });
  const own = named.filter((record) => projectOf(record) === projectId), inProject = own.length > 0 ? own : named;
  const nameless = inProject.filter((record) => chatSessionOwner(record).userId === undefined);
  return nameless.length > 0 ? nameless : inProject;
}

interface ChatToRemove {
  readonly sessionId: string;
  readonly userId: string | undefined;
  readonly workspace: string;
  readonly env: NodeJS.ProcessEnv;
  readonly storePath: string;
  readonly receiptDir: string;
  /** One chat has one record, but an older store can have it twice. */
  readonly records: readonly DurableRunRecord[];
  /** The saved chats that stay. */
  readonly others: readonly DurableRunRecord[];
}

async function removeChat(chat: ChatToRemove, ctx: RemoveContext): Promise<number> {
  const { sessionId, userId, workspace, env, storePath, records } = chat, deletedAt = new Date().toISOString();
  const memoryFile = resolveMemoryStorePath([], workspace, env), name = shownName(sessionId);
  const sameName = chat.others.map(chatSessionOwner).filter((other) => other.sessionId === sessionId);
  const words: ErasedChatWords = {
    // A record of a past turn names no project, and the store masks a user name that looks like a key.
    sessions: records.map((record) => ({ ...chatSessionOwner(record), isShared: sameName.some((other) => other.userId === userId || other.userId?.includes("[redacted") === true) })),
    typed: records.flatMap((record) => typedIn(wholeTranscript(record))),
    workspaceRoot: workspace, env, files: [path.join(path.dirname(memoryFile), "trajectories.jsonl")]
  };
  const turnsErased = eraseTurns(words);
  const { eraseSocietyRuns, omegaHomeResiduals } = await import("./chat/omega-home-residuals.js");
  const sessionFacts = records.flatMap((record) => typedIn(wholeTranscript(record)));
  eraseSocietyRuns({ env, facts: sessionFacts });
  const homeResiduals = omegaHomeResiduals({ workspaceRoot: workspace, storePath: memoryFile, env, facts: sessionFacts });
  const memory = await forgetInMemory({ sessionId, projectId: String(projectOf(records[0]!) ?? ""), userId }, chat, memoryFile, deletedAt);
  const receipts = await eraseChatSessions(storePath, records, chat.receiptDir, { reason: "session deletion", requestedBy: "omega sessions rm" });
  // A task says only the name of its chat: while another chat of that name is saved here, its tasks could be that one's.
  const store = openChatSessionStore([], workspace, { notify: () => undefined }, env);
  const tasks = sameName.length > 0 ? [] : (await Promise.all(records.map((record) => removeItsTasks(store, record, sessionId, deletedAt)))).flat();
  const marks = markErasedTurns(words), left = findChatWordsLeft({ ...words, turnsErased }), leftWords = chatWordsLeftText(left, shownName);
  const isGone = receipts.every((receipt) => receipt.erased), ok = receipts.every((receipt) => receipt.verified) && memory.left === 0 && !mayHoldErased(left) && marks.failed === undefined && homeResiduals.length === 0;
  if (ctx.json) {
    ctx.out.write(`${JSON.stringify({ sessionDelete: {
      ok, sessionId, removed: receipts.filter((receipt) => receipt.erased).length, verified: receipts.filter((receipt) => receipt.verified).length,
      heldBy: [...new Set(receipts.flatMap((receipt) => receipt.heldBy))], receiptDir: chat.receiptDir,
      pastTurnsErased: turnsErased.erased, tasksRemoved: tasks.map(({ id }) => id), memory: chatMemoryFields(memory), ...chatWordsLeftFields(left),
      ...(marks.failed === undefined ? {} : { pastTurnsNotMarked: marks.failed }),
      ...(homeResiduals.length === 0 ? {} : { omegaHomeResiduals: homeResiduals })
    } })}\n`);
    return ok ? 0 : 1;
  }
  const lines = [
    ...receipts.map((receipt) => summarizeChatSessionErasure(receipt, shownName)),
    ...(isGone ? ["Files it made stay."] : []),
    ...(turnsErased.erased === 0 ? [] : [`${turnsErased.erased} record${turnsErased.erased === 1 ? "" : "s"} of its past turns erased.`]),
    ...(memory.left === 0 ? [] : [`What memory kept of it could not all be taken out (${shownName(memory.reason ?? "unknown error")}). To take it out: omega memory erase --sessions ${wordToCopy(sessionId, "SESSION")} --store ${wordToCopy(memoryFile, "FILE")}`]),
    ...savedChatMemoryLines(memory.left === 0 ? memory : { ...memory, left: 0 }).map((line) => line.trim()),
    ...workOfItsTasks(tasks),
    ...(marks.failed === undefined ? [] : [`The records of its past turns that stay could not be marked (${marks.failed}), so a new chat can still recall them until you delete them.`]),
    ...(leftWords === undefined ? [] : [`Not deleted: ${leftWords}`]),
    ...(homeResiduals.length === 0 ? [] : [`Not deleted: ${homeResiduals.join(", ")} still contains the erased words`])
  ];
  ctx.out.write(`${isGone ? "Deleted" : "Not all deleted"}: ${name}\n${lines.map((line) => `  ${line}\n`).join("")}`);
  return ok ? 0 : 1;
}

/**
 * What memory, and Omega's teams, kept of the chat. Nobody named the memory file, so one that a chat here would not use, because it came
 * with the project, is not changed either; the answer says so. The brain of all folders and the one that `--solo` keeps in this folder are both
 * looked at: nothing saved says which one the chat used.
 */
async function forgetInMemory(chat: Parameters<typeof forgetChat>[1], { workspace, env }: ChatToRemove, memoryFile: string, deletedAt: string): Promise<ForgottenChat> {
  const forget = async (memory: Parameters<typeof forgetChat>[0], brainArgs: readonly string[]): Promise<ForgottenChat> => {
    brainWithoutDeletedChats(openSocietyBrain(brainArgs, { env, workspaceRoot: workspace }), memory, workspace, async () => undefined);
    return await forgetChat(memory, chat, deletedAt);
  };
  const none = new InMemoryMemoryStore();
  let first: ForgottenChat;
  try {
    first = await forget(existsSync(memoryFile) ? openMemoryFile(memoryFile, undefined, false) : none, []);
  } catch (error) {
    first = { erased: 0, going: 0, left: undefined, reason: whyOf(error), copies: [], asked: 0, others: 0 };
  }
  const solo = await forget(new InMemoryMemoryStore(), ["--solo"]), reason = first.reason ?? solo.reason, unclear = first.unclear ?? solo.unclear;
  return {
    ...first, erased: first.erased + solo.erased, left: first.left === undefined || solo.left === undefined ? undefined : first.left + solo.left,
    ...(reason === undefined ? {} : { reason }), ...(unclear === undefined ? {} : { unclear })
  };
}

function whyOf(error: unknown): string {
  return error instanceof Error ? (ownField(error as NodeJS.ErrnoException, "code") ?? error.message) : String(error);
}
