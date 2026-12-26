import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { echoAtOnce, takePastesAsText } from "@omega/agent-harness/pasted-input";
import {
  createOmegaCodeWorkerReplSession,
  omegaCodeWorkerReplSessionToJson,
  omegaDelegatedWorkArtifactRecordToJson,
  type JsonObject,
  type RunOutput,
  type JsonValue,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import {
  saveRemoteDelegatedWorkArtifactRecord,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { formatCodeWorkerReplCommandOutput } from "./code-worker-repl-output-format.js";
import {
  CODE_WORKER_UNREAD_SPEND_FLAG_EXIT_CODE,
  codeWorkerEqualsFormProblem,
  codeWorkerSpendFlagIn,
  codeWorkerUnreadSpendFlagMessage
} from "./code-worker-equals-form.js";
import { refutedVerificationCaveat } from "./code-worker-chat-run-receipt.js";
import { codeWorkerArgumentPosition, codeWorkerCommandForMessage, codeWorkerFlagForMessage, codeWorkerServerApiKeyEnvMessage, codeWorkerShownCommandName, codeWorkerUnrecognisedOption } from "./code-worker-refusal-names.js";
import { outputTruncationNotice } from "./output-truncation.js";
import { chatForgeGovernedRequested } from "./chat/forge-governed-wiring.js";
import { codeWorkerAnswerReader, retainCodeWorkerAnswerReader, withCodeWorkerReplTerminal } from "./code-worker-answer-reader.js";
import type { CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";

const silentComposerOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });

export interface CodeWorkerReplCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly stdin?: {
    on(event: string, listener: (...args: any[]) => void): any;
    once(event: string, listener: (...args: any[]) => void): any;
    resume(): any;
    setEncoding(encoding: BufferEncoding): any;
  };
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CodeWorkerReplCommandDeps<Io extends CodeWorkerReplCommandIo> {
  readonly continueCommand: (args: readonly string[], io: Io) => Promise<number>;
  readonly statusCommand: (args: readonly string[], io: Io) => Promise<number>;
  readonly briefCommand: (args: readonly string[], io: Io) => Promise<number>;
  readonly evalCommand: (args: readonly string[], io: Io) => Promise<number>;
  readonly proofCommand: (args: readonly string[], io: Io) => Promise<number>;
}

export async function codeWorkerRepl<Io extends CodeWorkerReplCommandIo>(
  args: readonly string[],
  io: Io,
  deps: CodeWorkerReplCommandDeps<Io>
): Promise<number> {
  if (io.stdin === undefined) {
    throw new Error("Usage: omega code-worker repl [--sandbox-root .] [--json|--jsonl] < input.txt");
  }
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? codeWorkerContinuitySessionId(args);
  const json = hasFlag(args, "--json");
  const jsonl = hasFlag(args, "--jsonl");
  const machineOutput = json || jsonl;
  const quiet = machineOutput || hasFlag(args, "--quiet");
  const baseArgs = codeWorkerReplBaseArgs(args);
  const outPath = codeWorkerReplOutPath(args, baseDir);
  const recordOptions = codeWorkerReplRecordOptions(args, baseDir, io);
  const turns: JsonObject[] = [];
  let stoppedReason = "stdin_closed";
  const renderBanner = () => {
    if (!quiet) io.stdout?.write(
      `Omega code-worker REPL\nWorkspace: ${baseDir}\nSession: ${sessionId}\nCommands: /help, /status, /brief, /eval, /proof, /fresh <task>, /exit, /quit\n\nomega> `
    );
  };
  const stdin = io.stdin as CodeWorkerApprovalTerminal["stdin"];
  const stdout = io.stdout as CodeWorkerApprovalTerminal["stdout"] | undefined;
  const composerOutput = machineOutput ? silentComposerOutput : stdout?.isTTY === true ? stdout : undefined;
  const composer = stdin.isTTY === true && composerOutput !== undefined && chatForgeGovernedRequested(baseArgs, process.env)
    ? { stdin, stdout: composerOutput }
    : null;
  // The interactive composer and the approval cards share one stream consumer. Protocol stdout
  // cannot display a card or echo input, so use the non-terminal refusal and a silent composer.
  const approvalTerminal = machineOutput ? null : composer;
  const lines = composer !== null
    ? codeWorkerReplTerminalLines(composer, renderBanner, quiet)
    : stdin.isTTY === true && stdout?.isTTY === true && !machineOutput
      ? codeWorkerReplTypedLines({ stdin, stdout }, renderBanner, quiet)
      : codeWorkerReplStreamLines(io.stdin, renderBanner);
  for await (const line of lines) {
    const exit = await withCodeWorkerReplTerminal(approvalTerminal, () => codeWorkerReplProcessLine(line, {
      args: baseArgs, io, deps, turns, jsonl, quiet, promptInReader: composer !== null
    }));
    if (exit) {
      stoppedReason = "operator_exit";
      break;
    }
  }
  const failedTurns = turns.filter((turn) => Number(turn.exitCode ?? 0) !== 0).length;
  return codeWorkerReplFinish({
    io,
    json,
    quiet,
    turns,
    failedTurns,
    baseDir,
    sessionId,
    stoppedReason,
    ...(outPath !== undefined ? { outPath } : {}),
    ...(recordOptions !== undefined ? { recordOptions } : {})
  });
}

async function* codeWorkerReplStreamLines(
  stdin: NonNullable<CodeWorkerReplCommandIo["stdin"]>,
  renderBanner: () => void
): AsyncGenerator<string> {
  stdin.setEncoding("utf8");
  stdin.resume();
  renderBanner();
  let buffer = "";
  for await (const chunk of stdin as unknown as AsyncIterable<string | Buffer>) {
    buffer += String(chunk);
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      yield line;
      newlineIndex = buffer.indexOf("\n");
    }
  }
  if (buffer.trim().length > 0) yield buffer;
}

/** Lines typed at a terminal that no approval card shares, also those typed during a turn. A paste is one message. */
async function* codeWorkerReplTypedLines(
  terminal: CodeWorkerApprovalTerminal,
  renderBanner: () => void,
  quiet: boolean
): AsyncGenerator<string> {
  renderBanner();
  const rl = createInterface({ input: terminal.stdin, output: echoAtOnce(terminal.stdout), terminal: true, historySize: 0, prompt: quiet ? "" : "omega> " });
  rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
  takePastesAsText(rl);
  try {
    yield* rl;
  } finally {
    rl.close();
  }
}

async function* codeWorkerReplTerminalLines(
  terminal: CodeWorkerApprovalTerminal,
  renderBanner: () => void,
  quiet: boolean
): AsyncGenerator<string> {
  const releaseReader = retainCodeWorkerAnswerReader(terminal.stdin);
  try {
    const reader = codeWorkerAnswerReader(terminal.stdin);
    if (terminal.stdin === process.stdin) process.stdin.ref();
    let render = renderBanner;
    for (;;) {
      const answer = await reader.read(terminal.stdout, render, undefined, undefined, "line", quiet ? "" : "omega> ");
      if (answer.ending !== "answer") {
        reader.close(); // the signal ends the process before anything else could restore the terminal
        if (answer.ending === "interrupt" && terminal.stdin === process.stdin) process.kill(process.pid, "SIGINT");
        return;
      }
      yield answer.line;
      render = () => { if (!quiet) terminal.stdout.write("omega> "); };
    }
  } finally {
    releaseReader();
  }
}

async function codeWorkerReplProcessLine<Io extends CodeWorkerReplCommandIo>(
  rawLine: string,
  input: {
    readonly args: readonly string[];
    readonly io: Io;
    readonly deps: CodeWorkerReplCommandDeps<Io>;
    readonly turns: JsonObject[];
    readonly jsonl: boolean;
    readonly quiet: boolean;
    readonly promptInReader: boolean;
  }
): Promise<boolean> {
  const task = rawLine.trim();
  if (task.length === 0) {
    if (!input.quiet && !input.promptInReader) {
      input.io.stdout?.write("omega> ");
    }
    return false;
  }
  const exit = /^\/(exit|quit)(?:\s+([\s\S]*))?$/.exec(task);
  if (exit !== null) {
    // `/exit` and `/quit` end the REPL whatever follows; an argument is refused, a flag named by its name only (lead rulings 181, 228, 244).
    if (exit[2] !== undefined) {
      const turn = codeWorkerReplCommandError(input.turns.length, exit[1]!, codeWorkerReplExitArgumentMessage(exit[1]!, exit[2]), REPL_EXIT_ARGUMENT_EXIT_CODE);
      input.turns.push(turn);
      if (input.jsonl) {
        input.io.stdout?.write(JSON.stringify({ protocol: "omega-code-worker-repl-turn/v0", action: "code-worker.repl.turn", ...turn }) + "\n");
      } else if (!input.quiet) {
        input.io.stdout?.write(`${String(turn.content)}\n`);
      }
    }
    return true;
  }

  const { turn, caveat } = task.startsWith("/")
    ? await codeWorkerReplRunSlashCommand(task, input)
    : await codeWorkerReplRunTask(task, input);
  input.turns.push(turn);
  if (input.jsonl) {
    input.io.stdout?.write(JSON.stringify({ protocol: "omega-code-worker-repl-turn/v0", action: "code-worker.repl.turn", ...turn }) + "\n");
  } else if (!input.quiet) {
    const content = typeof turn.content === "string" ? turn.content : JSON.stringify(turn.content);
    input.io.stdout?.write(`${caveat !== undefined ? `${caveat}\n\n` : ""}${content}\n\n${input.promptInReader ? "" : "omega> "}`);
  }
  return false;
}

/**
 * One REPL turn: the JSON object the session records, plus human-readable answer qualifications.
 * The verification caveat and shared truncation notice are presentation only; JSON retains raw
 * content and the structured outputTruncation outcome, including in persisted session turns.
 */
interface CodeWorkerReplTurn {
  readonly turn: JsonObject;
  readonly caveat?: string;
}

async function codeWorkerReplRunTask<Io extends CodeWorkerReplCommandIo>(
  task: string,
  input: {
    readonly args: readonly string[];
    readonly io: Io;
    readonly deps: CodeWorkerReplCommandDeps<Io>;
    readonly turns: readonly JsonObject[];
  }
): Promise<CodeWorkerReplTurn> {
  const turnIndex = input.turns.length;
  const { exitCode, value: run } = await runJsonSubcommand(input.deps.continueCommand, [...input.args, "--task", task, "--json"], input.io);
  return codeWorkerReplTurn(run, {
    kind: "task",
    turnIndex,
    taskPreview: preview(task, 500),
    exitCode,
    runId: stringFieldFromJson(run, "runId"),
    traceId: stringFieldFromJson(run, "traceId"),
    sessionId: stringFieldFromJson(run, "sessionId"),
    content: typeof run.content === "string" ? run.content : undefined,
    toolResults: Array.isArray(run.toolResults) ? run.toolResults.length : undefined,
    resumedInteractiveSession: isJsonObject(run.resumedInteractiveSession) ? run.resumedInteractiveSession : undefined,
    delegatedWorkRecordId: isJsonObject(run.delegatedWorkRecord) ? stringFieldFromJson(run.delegatedWorkRecord, "id") : undefined,
    interactiveSessionRecordId: isJsonObject(run.interactiveSessionRecord) ? stringFieldFromJson(run.interactiveSessionRecord, "id") : undefined,
    mailboxSessionId: codeWorkerRunMailboxSessionId(run)
  });
}

/** Reads core's marker field by field; anything that is not an exact output_limit or byte_limit marker is dropped. */
function codeWorkerReplOutputTruncation(raw: unknown): RunOutput["outputTruncation"] | undefined {
  if (!isJsonObject(raw) || !Object.hasOwn(raw, "reason")) return undefined;
  const field = (key: string): unknown => Object.hasOwn(raw, key) ? raw[key] : undefined;
  const reason = field("reason");
  const stop = field("providerStopReason");
  if (reason === "output_limit") return typeof stop === "string" ? { reason, providerStopReason: stop } : undefined;
  if (reason !== "byte_limit") return undefined;
  const limitBytes = field("limitBytes");
  const keptBytes = field("keptBytes");
  const originalBytes = field("originalBytes");
  const size = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!size(limitBytes) || limitBytes < 1 || !size(keptBytes) || !size(originalBytes)) return undefined;
  return { reason, limitBytes, keptBytes, originalBytes, ...(typeof stop === "string" ? { providerStopReason: stop } : {}) };
}

/** Keep core's answer qualification in both task and /fresh turns, separate from raw content. */
function codeWorkerReplTurn(run: JsonObject, turn: Record<string, unknown>): CodeWorkerReplTurn {
  const raw = Object.hasOwn(run, "outputTruncation") ? run.outputTruncation : undefined;
  const outputTruncation = codeWorkerReplOutputTruncation(raw);
  const caveat = [
    refutedVerificationCaveat(run.verification),
    outputTruncationNotice(outputTruncation === undefined ? undefined : { outputTruncation })
  ].filter((line) => line !== undefined && line.length > 0).join("\n\n");
  return {
    turn: cleanJsonObject({ ...turn, outputTruncation }),
    ...(caveat.length > 0 ? { caveat } : {})
  };
}

async function codeWorkerReplRunSlashCommand<Io extends CodeWorkerReplCommandIo>(
  rawCommand: string,
  input: {
    readonly args: readonly string[];
    readonly io: Io;
    readonly deps: CodeWorkerReplCommandDeps<Io>;
    readonly turns: readonly JsonObject[];
  }
): Promise<CodeWorkerReplTurn> {
  const turnIndex = input.turns.length;
  const parsed = shellWords(rawCommand);
  if (parsed === undefined) {
    return { turn: codeWorkerReplCommandError(turnIndex, codeWorkerReplKnownCommand(rawCommand), REPL_UNCLOSED_QUOTE_MESSAGE, REPL_UNCLOSED_QUOTE_EXIT_CODE) };
  }
  const { words, shown } = parsed;
  const command = words[0]?.slice(1) ?? "";
  const rest = words.slice(1);
  if (command === "help" || command === "?") {
    return { turn: cleanJsonObject({
      kind: "command",
      turnIndex,
      command: "help",
      exitCode: 0,
      content: "Commands: /status, /brief, /eval [record], /proof [flags], /fresh <task>, /exit, /quit"
    }) };
  }
  // /help above runs nothing, so it never refuses an argument. Each other slash command refuses a --spend-*
  // argument; a refusal names a flag, and the turn its command, only by a declared name, never any value (rulings 244, 287).
  const named = command.length === 0 ? "" : codeWorkerShownCommandName(shown[0]!.slice(1), REPL_SLASH_COMMANDS);
  const spendFlag = REPL_SLASH_COMMANDS.has(command) ? codeWorkerSpendFlagIn(rest, shown.slice(1)) : undefined;
  if (spendFlag !== undefined) {
    return { turn: codeWorkerReplCommandError(turnIndex, command, codeWorkerUnreadSpendFlagMessage(`/${command}`, spendFlag), CODE_WORKER_UNREAD_SPEND_FLAG_EXIT_CODE) };
  }
  const equalsForm = command === "fresh" ? undefined : codeWorkerEqualsFormProblem(rest, { shown: shown.slice(1) });
  if (equalsForm !== undefined) {
    return { turn: codeWorkerReplCommandError(turnIndex, named ?? "unknown", equalsForm) };
  }
  if (command === "fresh") {
    const freshTask = rawCommand.replace(/^\/fresh\s*/, "").trim();
    if (freshTask.length === 0) {
      return { turn: codeWorkerReplCommandError(turnIndex, "fresh", "Usage: /fresh <task>") };
    }
    const { exitCode, value } = await runJsonSubcommand(input.deps.continueCommand, [...input.args, "--fresh", "--task", freshTask, "--json"], input.io);
    return codeWorkerReplTurn(value, {
      kind: "command",
      turnIndex,
      command: "fresh",
      taskPreview: preview(freshTask, 500),
      exitCode,
      runId: stringFieldFromJson(value, "runId"),
      traceId: stringFieldFromJson(value, "traceId"),
      sessionId: stringFieldFromJson(value, "sessionId"),
      content: typeof value.content === "string" ? value.content : formatCodeWorkerReplCommandOutput("fresh", value),
      interactiveSessionRecordId: isJsonObject(value.interactiveSessionRecord) ? stringFieldFromJson(value.interactiveSessionRecord, "id") : undefined,
      mailboxSessionId: codeWorkerRunMailboxSessionId(value)
    });
  }
  if (command === "status") {
    return { turn: await codeWorkerReplRunJsonCommand(turnIndex, "status", input.deps.statusCommand, [...input.args, ...rest, "--json"], input.io) };
  }
  if (command === "brief") {
    return { turn: await codeWorkerReplRunJsonCommand(turnIndex, "brief", input.deps.briefCommand, [...input.args, ...rest, "--json"], input.io) };
  }
  if (command === "eval" || command === "evaluate") {
    const target = rest[0] !== undefined && !rest[0].startsWith("--") ? rest[0] : "latest";
    const flags = target === rest[0] ? rest.slice(1) : rest;
    return { turn: await codeWorkerReplRunJsonCommand(turnIndex, "eval", input.deps.evalCommand, [target, ...input.args, ...flags, "--json"], input.io) };
  }
  if (command === "proof" || command === "readiness" || command === "doctor") {
    return { turn: await codeWorkerReplRunJsonCommand(turnIndex, "proof", input.deps.proofCommand, [...input.args, ...rest, "--json"], input.io) };
  }
  const unknown = command.length === 0 ? "" : codeWorkerCommandForMessage(shown[0]!.slice(1), REPL_COMMAND_WORDS);
  return { turn: codeWorkerReplCommandError(turnIndex, named ?? "unknown", `Unknown REPL command${unknown !== undefined ? `: /${unknown}` : " (not shown: it may hold a value)"}. Try /help.`) };
}

async function codeWorkerReplRunJsonCommand<Io extends CodeWorkerReplCommandIo>(
  turnIndex: number,
  command: string,
  run: (args: readonly string[], io: Io) => Promise<number>,
  args: readonly string[],
  io: Io
): Promise<JsonObject> {
  const { exitCode, value } = await runJsonSubcommand(run, args, io);
  return cleanJsonObject({
    kind: "command",
    turnIndex,
    command,
    exitCode,
    content: formatCodeWorkerReplCommandOutput(command, value),
    result: value
  });
}

function codeWorkerReplCommandError(turnIndex: number, command: string, content: string, exitCode = 1): JsonObject {
  return cleanJsonObject({
    kind: "command",
    turnIndex,
    command,
    exitCode,
    content
  });
}

/** The slash commands `codeWorkerReplRunSlashCommand` dispatches but `/help` and `/fresh <task>`: none reads `--spend-*`. */
const REPL_SLASH_COMMANDS: ReadonlySet<string> = new Set(["status", "brief", "eval", "evaluate", "proof", "readiness", "doctor"]);
/** Every command word the REPL reads: an unknown-command refusal shows no other word, and names text glued to one by it. */
const REPL_COMMAND_WORDS: ReadonlySet<string> = new Set([...REPL_SLASH_COMMANDS, "help", "?", "fresh", "exit", "quit"]);

/** The exit code of the turn that refuses an argument after `/exit` or `/quit`: a usage error. */
const REPL_EXIT_ARGUMENT_EXIT_CODE = 2;

/**
 * `/exit` or `/quit` with an argument: the REPL ends; its first word, if a flag, is named only by a declared flag name,
 * or else by its position (`codeWorkerFlagForMessage`, lead rulings 244, 273 and 287), and any other word is never repeated.
 */
function codeWorkerReplExitArgumentMessage(command: string, argument: string): string {
  const first = argument.trim().split(/\s+/)[0] ?? "";
  const named = first.startsWith("-") ? codeWorkerFlagForMessage(first, codeWorkerUnrecognisedOption(codeWorkerArgumentPosition(0))) : "the text after it (not a flag, not shown)";
  return `/${command} takes no argument: the REPL ended without reading ${named}.`;
}

/** The exit code of the turn that refuses a slash command line with an unclosed quote: a usage error. */
const REPL_UNCLOSED_QUOTE_EXIT_CODE = 2;

/** The text of that turn: it shows no part of the line, which may hold a secret, and the REPL goes on. */
const REPL_UNCLOSED_QUOTE_MESSAGE =
  "A slash command with an unclosed quote was not run, and its line is not shown: close the quote, or escape it with a backslash.";

/** The `command` that turn records: the slash command if the REPL knows its first word (`/?` is `help`), else `unknown`. */
function codeWorkerReplKnownCommand(rawCommand: string): string {
  const first = rawCommand.slice(1).split(/\s/)[0] ?? "";
  if (first === "?") return "help";
  return first === "help" || first === "fresh" || REPL_SLASH_COMMANDS.has(first) ? first : "unknown";
}

async function runJsonSubcommand<Io extends CodeWorkerReplCommandIo>(
  run: (args: readonly string[], io: Io) => Promise<number>,
  args: readonly string[],
  io: Io
): Promise<{ readonly exitCode: number; readonly value: JsonObject }> {
  const stdout: string[] = [];
  const exitCode = await run(args, {
    ...io,
    stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
  } as Io);
  const raw = stdout.join("").trim();
  const parsed = raw.length > 0 ? JSON.parse(raw) as unknown : {};
  return { exitCode, value: isJsonObject(parsed) ? parsed : { value: parsed as JsonValue } };
}

function codeWorkerRunMailboxSessionId(run: JsonObject): string | undefined {
  if (!isJsonObject(run.mailbox)) {
    return undefined;
  }
  const direct = stringFieldFromJson(run.mailbox, "sessionId");
  if (direct !== undefined) {
    return direct;
  }
  return isJsonObject(run.mailbox.session) ? stringFieldFromJson(run.mailbox.session, "id") : undefined;
}

async function codeWorkerReplFinish(input: {
  readonly io: CodeWorkerReplCommandIo;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly turns: readonly JsonObject[];
  readonly failedTurns: number;
  readonly baseDir: string;
  readonly sessionId: string;
  readonly stoppedReason: string;
  readonly outPath?: string;
  readonly recordOptions?: CodeWorkerReplRecordOptions;
}): Promise<number> {
  const artifact = createOmegaCodeWorkerReplSession({
    status: input.failedTurns === 0 ? "succeeded" : "failed",
    baseDir: input.baseDir,
    sessionId: input.sessionId,
    failedTurns: input.failedTurns,
    stoppedReason: input.stoppedReason,
    ...(input.outPath !== undefined ? { out: input.outPath } : {}),
    ...(input.outPath !== undefined ? { artifactRefs: [`file:${path.resolve(input.outPath)}`] } : {}),
    turns: input.turns
  });
  const packet = omegaCodeWorkerReplSessionToJson(artifact);
  if (input.outPath !== undefined) {
    await writeJsonFile(input.outPath, packet);
  }
  const record = input.recordOptions !== undefined
    ? await saveCodeWorkerReplRecord(artifact, input.recordOptions)
    : undefined;
  const response = record !== undefined
    ? cleanJsonObject({ ...packet, replRecord: omegaDelegatedWorkArtifactRecordToJson(record) })
    : packet;
  if (input.json) {
    writeJson(input.io, response);
  } else if (!input.quiet) {
    input.io.stdout?.write(`\nCode-worker REPL: ${packet.status} turns=${input.turns.length} failed=${input.failedTurns}\n`);
    if (record !== undefined) {
      input.io.stdout?.write(`Saved REPL record: ${record.id}\n`);
    }
  }
  return input.failedTurns > 0 ? 1 : 0;
}

interface CodeWorkerReplRecordOptions {
  readonly storePath?: string;
  readonly serverUrl?: string;
  readonly auth: OmegaCliServerAuth;
  readonly recordId?: string;
  readonly source: string;
  readonly tags: readonly string[];
}

function codeWorkerReplRecordOptions(
  args: readonly string[],
  baseDir: string,
  io: CodeWorkerReplCommandIo
): CodeWorkerReplRecordOptions | undefined {
  const recordId = valueAfter(args, "--repl-record-id") ?? valueAfter(args, "--repl-session-record-id");
  const shouldSave = hasFlag(args, "--save-repl-record") || hasFlag(args, "--save-session-record") || recordId !== undefined;
  if (!shouldSave) {
    return undefined;
  }
  const serverUrl = codeWorkerReplServerUrlFromArgs(args);
  return {
    ...(serverUrl !== undefined
      ? { serverUrl }
      : { storePath: codeWorkerReplStorePath(args, baseDir) }),
    auth: serverUrl !== undefined ? codeWorkerReplServerAuthFromArgs(args, io) : { enabled: false, headers: {} },
    ...(recordId !== undefined ? { recordId } : {}),
    source: valueAfter(args, "--repl-record-source") ?? "omega-cli:code-worker-repl",
    tags: valuesAfter(args, "--repl-record-tag")
  };
}

async function saveCodeWorkerReplRecord(
  artifact: ReturnType<typeof createOmegaCodeWorkerReplSession>,
  options: CodeWorkerReplRecordOptions
): Promise<OmegaDelegatedWorkArtifactRecord> {
  const input = {
    ...(options.recordId !== undefined ? { id: options.recordId } : {}),
    artifact,
    source: options.source,
    tags: options.tags
  } satisfies Parameters<OmegaDelegatedWorkArtifactStore["save"]>[0];
  if (options.serverUrl !== undefined) {
    return saveRemoteDelegatedWorkArtifactRecord(options.serverUrl, options.auth, cleanJsonObject(input));
  }
  return withDelegatedWorkArtifactStore(options.storePath!, (store) => store.save(input));
}

function codeWorkerReplOutPath(args: readonly string[], baseDir: string): string | undefined {
  const raw = valueAfter(args, "--repl-out") ??
    valueAfter(args, "--session-out") ??
    valueAfter(args, "--out");
  return raw !== undefined ? path.resolve(baseDir, raw) : undefined;
}

function codeWorkerReplStorePath(args: readonly string[], baseDir: string): string {
  return path.resolve(baseDir, valueAfter(args, "--store") ?? valueAfter(args, "--delegated-work-store") ?? ".omega/delegated-work.json");
}

function codeWorkerReplServerUrlFromArgs(args: readonly string[]): string | undefined {
  const serverUrl = valueAfter(args, "--server");
  return serverUrl !== undefined ? withoutTrailingSlashes(serverUrl) : undefined;
}

function codeWorkerReplServerAuthFromArgs(args: readonly string[], io: CodeWorkerReplCommandIo): OmegaCliServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = (io.env ?? process.env)[envName]?.trim();
  if (!apiKey) {
    throw new Error(codeWorkerServerApiKeyEnvMessage(envName));
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function codeWorkerReplBaseArgs(args: readonly string[]): string[] {
  const valueFlags = new Set([
    "--task",
    "--input",
    "--prompt",
    "--task-file",
    "--input-file",
    "--prompt-file",
    "--out",
    "--trace-out",
    "--record-id",
    "--delegated-record-id",
    "--mailbox-task-delivery-id",
    "--mailbox-result-delivery-id",
    "--interactive-session-record-id",
    "--patch-out",
    "--patch-record-id",
    "--patch-capture-record-id",
    "--repl-out",
    "--session-out",
    "--repl-record-id",
    "--repl-session-record-id",
    "--repl-record-source",
    "--repl-record-tag"
  ]);
  const bareFlags = new Set(["--json", "--jsonl", "--quiet", "--stdin", "--save-repl-record", "--save-session-record"]);
  const output: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (bareFlags.has(arg)) {
      continue;
    }
    if (valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    output.push(arg);
  }
  return output;
}

function codeWorkerContinuityBaseDir(args: readonly string[], cwd: string): string {
  return path.resolve(valueAfter(args, "--sandbox-root") ?? valueAfter(args, "--workspace") ?? cwd);
}

function codeWorkerContinuitySessionId(args: readonly string[]): string {
  return valueAfter(args, "--continuity-session-id") ?? "omega-code-worker-continuity";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === flag) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function stringFieldFromJson(value: JsonObject, field: string): string | undefined {
  const raw = value[field];
  return typeof raw === "string" ? raw : undefined;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value, (_key, item) => (item === undefined ? undefined : item))) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJson(io: CodeWorkerReplCommandIo, value: unknown): void {
  io.stdout?.write(`${JSON.stringify(value, null, 2)}\n`);
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

/**
 * The words of a slash command line, unquoted, and each word as a refusal may name it (`shown`): cut where a quote
 * opens or closes after its first character, a `"` marking the cut when text follows it, so a value quoted after a
 * flag's name (`--api-key"<key>"`) is told apart from the name and never shown. `undefined` when a quote is never
 * closed: the slash command is then refused without showing any part of the line.
 */
function shellWords(command: string): { readonly words: string[]; readonly shown: string[] } | undefined {
  const words: string[] = [];
  const shown: string[] = [];
  let current = "";
  let cut: number | undefined;
  let quote: "'" | "\"" | undefined;
  let inWord = false;
  const quoteBoundary = (): void => {
    if (cut === undefined && current.length > 0) cut = current.length;
  };
  const pushWord = (): void => {
    words.push(current);
    shown.push(cut === undefined || cut === current.length ? current : `${current.slice(0, cut)}"`);
    current = "";
    cut = undefined;
    inWord = false;
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== undefined) {
      if (char === quote) {
        quoteBoundary();
        quote = undefined;
      } else if (quote === "\"" && char === "\\" && index + 1 < command.length) {
        index += 1;
        current += command[index]!;
      } else {
        current += char;
      }
      inWord = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (inWord) {
        pushWord();
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quoteBoundary();
      quote = char;
      inWord = true;
      continue;
    }
    if (char === "\\" && index + 1 < command.length) {
      index += 1;
      current += command[index]!;
      inWord = true;
      continue;
    }
    current += char;
    inWord = true;
  }

  if (quote !== undefined) {
    return undefined;
  }
  if (inWord) {
    pushWord();
  }
  return { words, shown };
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
import { withoutTrailingSlashes } from "./edge-runs.js";
