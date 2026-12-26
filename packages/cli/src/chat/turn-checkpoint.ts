import {
  redactSecretsInText,
  screenToolResultSecrets,
  type DurableRunStore,
  type MemoryRecord,
  type MemoryStore,
  type Message,
  type ToolCall,
  type ToolResult,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import { assertHeldSecretAdmission, heldSecretValuesNow, knownSecretValues, stringifyRedacted } from "../connect/known-secret-values.js";
import { toToolCallRecord, toToolResultRecord } from "./stream-records.js";
import type { ChatToolCallRecord, ChatToolResultRecord } from "./types.js";
import { namedWaitMs } from "./asked-wait.js"; import { spendStopReason } from "./hard-budget.js";
import { isQuestionOnlyUserInput } from "./question-only.js"; import { endOfStep } from "./finished-steps.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { teamResults, teamResultsText, type TeamResult } from "./team-results.js";
import { TURN_STOPPED, workDone, workSteps, type CommandOutput, type EndInWords } from "./turn-work-done.js";
import { answerRow, dropAnsweredTurnWork, turnWorkOf, turnWorkRows, withTurnWork, type TurnWork } from "./turn-work.js"; import { isContextWindowFullError, tokensAllowed } from "./context-window-full.js";
import {
  chatFailedTurnOf,
  CHAT_FAILED_TURN_METADATA_KEY,
  CHAT_FAILED_TURN_PROTOCOL,
  CHAT_FAILED_TURN_VERSION,
  persistTranscript
} from "./session-controls.js";

export { isQuestionOnlyUserInput } from "./question-only.js";

export const CHECKPOINT_SOURCE_METADATA_KEY = "checkpointSource";
export const CHECKPOINT_SOURCE_METADATA_VALUE = "omega-chat/turn-checkpoint";

export interface InterruptedTurnCheckpointInput {
  /** Rows between the question and the turn's answer: an answer that the person has read and that was worked on (refused-answer.ts). */
  readonly shownBefore?: readonly Message[] | undefined;
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly userContent: string;
  readonly assistantContent: string; readonly userId?: string;
  /** What the turn had done: the next request tells the model, so that it does not do it again. */
  readonly toolCalls?: readonly ChatToolCallRecord[];
  readonly toolResults?: readonly ToolResult[];
  /** The runtime's own rows of these steps, and where the model was. */
  readonly committed?: readonly Message[];
  readonly ranAt?: string;
  /** The user row is already present when replacing an assistant response. */
  readonly reuseExistingUser?: boolean;
  /** What wrote the user row when the user did not (`withTurnOrigin`). */
  readonly rowTag?: string | undefined;
}

export interface ChatFailedTurnOutput {
  readonly id: string;
  readonly name: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly stdoutFile?: string;
  readonly stderrFile?: string;
}

export interface ChatFailedTurnRecord {
  readonly protocol: typeof CHAT_FAILED_TURN_PROTOCOL;
  readonly version: typeof CHAT_FAILED_TURN_VERSION;
  readonly partialText: string;
  readonly error: string;
  readonly cause?: string;
  /** When the provider said that it takes requests again. */
  readonly retryAt?: string;
  /** The model that was asked. */
  readonly model?: string;
  readonly toolCalls: readonly ChatToolCallRecord[];
  readonly toolResults: readonly ChatToolResultRecord[];
  readonly outputs: readonly ChatFailedTurnOutput[];
  /** What the teams of the turn gave back, for the next request. Absent when no team ran. */
  readonly teamResults?: readonly TeamResult[];
}

export interface FailedTurnCheckpointInput {
  /** Rows between the question and the turn's answer: an answer that the person has read and that was worked on (refused-answer.ts). */
  readonly shownBefore?: readonly Message[] | undefined;
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly userContent: string;
  readonly assistantContent?: string;
  readonly error: unknown;
  readonly model?: string;
  readonly cause?: string;
  readonly toolCalls?: readonly ChatToolCallRecord[];
  readonly toolResults?: readonly ToolResult[];
  /** The runtime's own rows of these steps, and where the model was. */
  readonly committed?: readonly Message[];
  readonly ranAt?: string;
  readonly userId?: string;
  /** The user row is already present when replacing an assistant response. */
  readonly reuseExistingUser?: boolean;
  /** What wrote the user row when the user did not (`withTurnOrigin`). */
  readonly rowTag?: string | undefined;
}

export interface CompletedTurnCheckpointInput {
  /** Rows between the question and the turn's answer: an answer that the person has read and that was worked on (refused-answer.ts). */
  readonly shownBefore?: readonly Message[] | undefined;
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly memory: MemoryStore;
  readonly agentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly transcriptUserContent: string;
  /** What the turn did, and which tools only read: what may have done something stays known in the chat (finished-steps.ts). */
  readonly steps?: EndedTurnSteps;
  readonly onlyReads?: (tool: string) => boolean;
  readonly userInputForMemory: string;
  readonly assistantContent: string;
  /** The user row is already present when replacing an assistant response. */
  readonly reuseExistingUser?: boolean;
  /** What wrote the user row when the user did not (`withTurnOrigin`). */
  readonly rowTag?: string | undefined;
  readonly correction?: unknown;
  /**
   * the chat's `--user`. With it the owner-less workspace project note is skipped: other users of the
   * project would recall it, and an erase by owner would leave it behind.
   */
  readonly userId?: string;
  /**
   * when true, a question-only turn (see `isQuestionOnlyUserInput`) stays in the session transcript and is
   * not written as a workspace project note. In a shared project such copies outrank the facts that answer them.
   */
  readonly skipQuestionOnlyWorkspaceMemory?: boolean;
}

export interface CompletedTurnCheckpointResult {
  readonly memoryRecorded: boolean;
  readonly memorySkipped: boolean;
  /**
   * The project note the checkpoint stored, when it stored one. Its write goes through the store's write gate, which
   * masks personal data, so the chat's masked-write line reads it (`withMaskedMemoryWrites`). This is still this
   * turn's own write when cleanup retires it: the notice reports what was written and masked, not what remains.
   */
  readonly record?: MemoryRecord;
  /** Human-readable warning surfaced on the turn when project memory could not be saved. */
  readonly memoryWarning?: string;
  /** Human-readable warning surfaced on the turn when the session transcript copy could not be saved (absent when it was). */
  readonly sessionWarning?: string;
}

function hasReusableUserRow(history: readonly Message[], content: string): boolean {
  const last = history.at(-1);
  return last?.role === "user" && last.content === content;
}

/** The row of a turn's question, unless the chat has it already. */
export function questionRow(
  input: Pick<InterruptedTurnCheckpointInput, "history" | "userContent" | "userId" | "reuseExistingUser" | "rowTag">,
): Message[] {
  if (input.reuseExistingUser === true && hasReusableUserRow(input.history, input.userContent)) return [];
  return [withChatTurnAuthor(withTurnOrigin({ role: "user", content: input.userContent }, ownField(input, "rowTag")), ownField(input, "userId"))];
}

export async function checkpointInterruptedTurn(input: InterruptedTurnCheckpointInput): Promise<void> {
  await knownSecretValues().catch(() => undefined); // the saved keys too, for the list
  input.history.push(...questionRow(input), ...(ownField(input, "shownBefore") ?? []));
  const row = endedTurnRow(TURN_STOPPED, stepsOfInput(input), { said: input.assistantContent });
  input.history.push(row ?? { role: "assistant", content: input.assistantContent });
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
}

/** The steps of a turn. `committed` are the rows the runtime made of them for the model, as far as it had. */
export interface EndedTurnSteps {
  readonly calls: readonly (ToolCall | ChatToolCallRecord)[];
  readonly results: readonly ToolResult[];
  readonly committed?: readonly Message[] | undefined;
  readonly notBegun?: ReadonlySet<string> | undefined;
  /** Where the model was (words-of-chats.ts). */
  readonly ranAt?: string | undefined;
}

const stepsOfInput = (input: Pick<InterruptedTurnCheckpointInput, "toolCalls" | "toolResults" | "committed" | "ranAt">): EndedTurnSteps => ({
  calls: input.toolCalls ?? [], results: input.toolResults ?? [], committed: input.committed, ranAt: input.ranAt,
});

function turnWorkOfSteps({ calls, results, committed, notBegun, ranAt }: EndedTurnSteps, text: string, teams = teamResultsOf(results)): TurnWork {
  const made = calls.filter(({ id }) => notBegun?.has(id) !== true);
  return {
    steps: made.length,
    text,
    ...(teams === undefined ? {} : { teams }),
    rows: turnWorkRows(committed ?? [], made.map(({ id, name, ...call }) => ({ id, name: name as ToolCall["name"], arguments: ownField(call, "arguments") ?? {} })), results),
    ...(ranAt === undefined ? {} : { ranAt }),
  };
}

/** The steps of a turn as the model saw them, for `answerRow`. */
export const stepRows = (steps: EndedTurnSteps): Pick<TurnWork, "rows" | "ranAt"> => turnWorkOfSteps(steps, "");

/** An answer that stands for work which is not done: the steps go along, so that `/continue` goes on from them. */
export const withTurnSteps = (row: Message, steps: EndedTurnSteps): Message =>
  withTurnWork(row, turnWorkOfSteps(steps, typeof row.content === "string" ? row.content : ""));

/**
 * The row that says how a turn without an answer ended, with its steps for the next request; undefined when it had called no tool.
 * `said` is what the model had written before that, `note` what the next request reads beside the steps.
 */
export function endedTurnRow(end: string, steps: EndedTurnSteps, { said = "", note = "" }: { readonly said?: string; readonly note?: string } = {}): Message | undefined {
  const teams = teamResultsOf(steps.results);
  const done = turnWork(end, steps.calls, steps.results, steps.notBegun, teams);
  if (done === undefined) return undefined;
  const behind = (text: string): string => `${said}\n\n${text}`.trimStart();
  return withTurnWork({ role: "assistant", content: behind(done) }, turnWorkOfSteps(steps, behind(`${end}\n${note}`.trimEnd()), teams));
}

export type TurnWorkInput = [toolCalls: readonly (ToolCall | ChatToolCallRecord)[], toolResults: readonly ToolResult[], notBegun?: ReadonlySet<string> | undefined, teams?: string | undefined];

/** The same under a line of its own that says how the turn ended. */
export function turnWork(end: string, ...[toolCalls, toolResults, notBegun, teams = teamResultsOf(toolResults)]: TurnWorkInput): string | undefined {
  const held = heldValues();
  if (held === undefined) return undefined;
  const done = workDone(workSteps(toolCalls, toolResults, (call, result) => ({
    call: call === undefined || "argumentKeys" in call ? call : toToolCallRecord(call),
    ...(result === undefined ? {} : { result: toToolResultRecord(result), output: shellOutput(result, held), inWords: endInWords(result) }),
    notBegun: call !== undefined && notBegun?.has(call.id) === true,
  })), held);
  return done === undefined ? undefined : `${end}\n${done}${teams === undefined ? "" : `\n\n${teams}`}`;
}

/** What the words of an answer say when the answer itself counts as good, as that of an MCP server can: undefined when it was done. */
function endInWords({ ok, content }: ToolResult): EndInWords | undefined {
  const parts: unknown = Array.isArray(content) || content === null || typeof content !== "object" ? content : ownField(content, "content");
  if (ok === false || !Array.isArray(parts)) return undefined;
  const end = endOfStep(JSON.stringify(content));
  if (end === "done") return undefined;
  const words = parts.map((part: unknown) => (part !== null && typeof part === "object" ? ownField(part, "text") : undefined)).filter((text) => typeof text === "string").join(" ");
  const held = heldValues();
  return { end, words: held === undefined ? "" : hiderOf(held)(words) };
}

/** What the teams of a turn gave back, masked. */
function teamResultsOf(results: readonly ToolResult[]): string | undefined {
  const held = heldValues();
  return held === undefined ? undefined : teamResultsText(teamResults(results, hiderOf(held)));
}

/** Takes the secrets out of a text that a tool or a model wrote. */
const hiderOf = (held: readonly string[]) => (text: string): string =>
  redactSecretsInText(sanitizeExternalTerminalText(String(screenToolResultSecrets(text).value)), { values: held });

/** The keys this process holds. Undefined when it holds more than it can keep apart: then nothing is listed. */
function heldValues(): readonly string[] | undefined {
  try {
    return heldSecretValuesNow();
  } catch {
    return undefined;
  }
}

export async function checkpointFailedTurn(input: FailedTurnCheckpointInput): Promise<void> {
  const failedTurn = await createFailedTurnRecord(input);
  input.history.push(...questionRow(input), ...(ownField(input, "shownBefore") ?? []));
  input.history.push(failedTurnMessage(failedTurn, { steps: stepsOfInput(input) }));
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
}

/** Build the bounded durable evidence for a failed turn without adding it to a transcript. */
export async function createFailedTurnRecord(
  input: Pick<FailedTurnCheckpointInput, "assistantContent" | "error" | "model" | "cause" | "toolCalls" | "toolResults">,
): Promise<ChatFailedTurnRecord> {
  const failedTurn = await failedTurnRecord(input), model = ownField(input, "model");
  return trimFailedTurnRecord(model === undefined ? failedTurn : { ...failedTurn, model });
}

/** Turn a failure record into the assistant message persisted in a chat transcript. */
export function failedTurnMessage(
  failedTurn: ChatFailedTurnRecord,
  options: { readonly includePartialText?: boolean; readonly steps?: EndedTurnSteps | undefined } = {},
): Message {
  const partial = options.includePartialText === false || failedTurn.partialText.length === 0
    ? ""
    : `\n\nPartial answer:\n${failedTurn.partialText}`;
  const ends = new Map(options.steps?.results.map((result) => [result.id, endInWords(result)]));
  const done = workDone(workSteps(failedTurn.toolCalls, failedTurn.toolResults, (call, result) => ({
    call,
    result,
    output: failedTurn.outputs.find((output) => output.id === result?.id),
    inWords: ends.get(result?.id ?? ""),
  })));
  const teams = teamResultsText(ownField(failedTurn, "teamResults") ?? []);
  const row: Message = {
    role: "assistant",
    content: `Turn failed: ${failedTurn.error}${done === undefined ? "" : `\n\n${done}`}${partial}${teams === undefined ? "" : `\n\n${teams}`}`,
    metadata: { [CHAT_FAILED_TURN_METADATA_KEY]: failedTurn as unknown as JsonValue },
  };
  return done === undefined || options.steps === undefined ? row : withTurnWork(row, turnWorkOfSteps(options.steps, `Turn failed: ${failedTurn.error}${partial}`));
}

const FAILED_TURN_TEXT_MAX_CHARS = 4_000;
const FAILED_TURN_ERROR_MAX_CHARS = 1_000;
const FAILED_TURN_OUTPUT_MAX_CHARS = 4_000;
const FAILED_TURN_MAX_TOOL_ROWS = 32;
const FAILED_TURN_CALL_ID_MAX_CHARS = 256;
const FAILED_TURN_CALL_KEY_MAX_CHARS = 128;
const FAILED_TURN_CALL_MAX_KEYS = 64;
const FAILED_TURN_CALL_ARGUMENT_MAX_JSON_CHARS = 8_000;
const FAILED_TURN_RECORD_MAX_JSON_CHARS = 120_000;

/** What is kept of an output: more than the list shows. */
const SHELL_OUTPUT_KEPT_CHARS = 1_000;
/** A running turn is saved again and again, and its outputs can be long: each is screened once. */
const shellOutputs = new WeakMap<ToolResult, CommandOutput>();
/** The end of what a command printed, and its exit code. Nothing for any other tool. */
function shellOutput(result: ToolResult, held: readonly string[]): CommandOutput | undefined {
  const known = shellOutputs.get(result);
  if (known !== undefined) return known;
  if (result.name !== "shell" && result.name !== "terminal_exec") return undefined;
  if (result.content === null || typeof result.content !== "object" || Array.isArray(result.content)) return undefined;
  const { stdout, stderr, exitCode } = result.content as Record<string, unknown>;
  // Screened whole before the cut: a secret without its start is not recognised any more.
  const hide = hiderOf(held);
  const end = (text: string): string => hide(text).slice(-SHELL_OUTPUT_KEPT_CHARS);
  const output: CommandOutput = {
    id: result.id,
    ...(typeof stdout === "string" ? { stdout: end(stdout) } : {}),
    ...(typeof stderr === "string" ? { stderr: end(stderr) } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
  };
  shellOutputs.set(result, output);
  return output;
}

async function failedTurnRecord(input: Pick<FailedTurnCheckpointInput, "assistantContent" | "error" | "cause" | "toolCalls" | "toolResults">): Promise<ChatFailedTurnRecord> {
  const secrets = await knownSecretValues().catch(() => [] as string[]);
  const safe = (value: string, max: number): string => {
    const screened = sanitizeExternalTerminalText(String(screenToolResultSecrets(value).value));
    const serialized = stringifyRedacted(screened, secrets);
    const redacted = (() => {
      try {
        const parsed: unknown = JSON.parse(serialized);
        return typeof parsed === "string" ? parsed : screened;
      } catch {
        return screened;
      }
    })();
    return redacted.length <= max ? redacted : `${redacted.slice(0, Math.max(0, max - 1))}…`;
  };
  const held = heldValues();
  const teams = held === undefined ? [] : teamResults(input.toolResults ?? [], hiderOf(held));
  const stopped = spendStopReason(input.error), rawError = stopped ?? (input.error instanceof Error ? input.error.message : String(input.error));
  const wait = namedWaitMs(input.error);
  const rawResults = (input.toolResults ?? []).slice(-FAILED_TURN_MAX_TOOL_ROWS);
  const toolResults = rawResults.map(toToolResultRecord).map((result) => ({
    ...result,
    id: safe(result.id, FAILED_TURN_CALL_ID_MAX_CHARS),
    name: safe(result.name, FAILED_TURN_CALL_ID_MAX_CHARS),
    summary: safe(result.summary, FAILED_TURN_ERROR_MAX_CHARS),
    ...(result.error !== undefined ? { error: safe(result.error, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
    ...(result.refusal !== undefined ? {
      refusal: {
        code: safe(result.refusal.code, FAILED_TURN_ERROR_MAX_CHARS),
        cause: safe(result.refusal.cause, FAILED_TURN_ERROR_MAX_CHARS),
        next: safe(result.refusal.next, FAILED_TURN_ERROR_MAX_CHARS),
      }
    } : {})
  }));
  const outputs = rawResults.flatMap((result): ChatFailedTurnOutput[] => {
    if (result.content === null || typeof result.content !== "object" || Array.isArray(result.content)) return [];
    const content = result.content as Record<string, unknown>;
    const isShell = result.name === "shell" || result.name === "terminal_exec";
    if (!isShell) return [];
    const stdout = typeof content.stdout === "string" ? safe(content.stdout, FAILED_TURN_OUTPUT_MAX_CHARS) : undefined;
    const stderr = typeof content.stderr === "string" ? safe(content.stderr, FAILED_TURN_OUTPUT_MAX_CHARS) : undefined;
    const evidence = content.evidence !== null && typeof content.evidence === "object" && !Array.isArray(content.evidence)
      ? content.evidence as Record<string, unknown> : undefined;
    const stdoutFile = typeof evidence?.stdoutFile === "string" ? safe(evidence.stdoutFile, 512) : undefined;
    const stderrFile = typeof evidence?.stderrFile === "string" ? safe(evidence.stderrFile, 512) : undefined;
    return [{
      id: safe(result.id, FAILED_TURN_CALL_ID_MAX_CHARS),
      name: safe(result.name, FAILED_TURN_CALL_ID_MAX_CHARS),
      ...(stdout !== undefined ? { stdout } : {}),
      ...(stderr !== undefined ? { stderr } : {}),
      ...(typeof content.exitCode === "number" ? { exitCode: content.exitCode } : {}),
      ...(typeof content.timedOut === "boolean" ? { timedOut: content.timedOut } : {}),
      ...(stdoutFile !== undefined ? { stdoutFile } : {}),
      ...(stderrFile !== undefined ? { stderrFile } : {})
    }];
  });
  return {
    protocol: CHAT_FAILED_TURN_PROTOCOL,
    version: CHAT_FAILED_TURN_VERSION,
    partialText: safe(input.assistantContent ?? "", FAILED_TURN_TEXT_MAX_CHARS),
    error: safe(rawError, FAILED_TURN_ERROR_MAX_CHARS),
    ...(input.cause !== undefined ? { cause: safe(stopped ?? input.cause, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
    ...(wait > 0 ? { retryAt: new Date(Date.now() + wait).toISOString() } : {}),
    toolCalls: (input.toolCalls ?? []).slice(-FAILED_TURN_MAX_TOOL_ROWS).map((call) => {
      const callArguments = ownField(call, "arguments");
      let argumentsValue: JsonObject | undefined;
      if (callArguments !== undefined) {
        try {
          const screened = screenToolResultSecrets(callArguments).value;
          if (JSON.stringify(screened).length <= FAILED_TURN_CALL_ARGUMENT_MAX_JSON_CHARS) {
            argumentsValue = screened as JsonObject;
          }
        } catch {
          // A malformed provider object must not make failure persistence fail.
        }
      }
      return {
        id: safe(call.id, FAILED_TURN_CALL_ID_MAX_CHARS),
        name: safe(call.name, FAILED_TURN_CALL_ID_MAX_CHARS),
        argumentKeys: call.argumentKeys.slice(0, FAILED_TURN_CALL_MAX_KEYS).map((key) => safe(key, FAILED_TURN_CALL_KEY_MAX_CHARS)),
        ...(call.argumentDigest !== undefined ? { argumentDigest: safe(call.argumentDigest, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
        ...(argumentsValue !== undefined ? { arguments: argumentsValue } : {})
      };
    }),
    toolResults,
    outputs,
    ...(teams.length > 0 ? { teamResults: teams } : {}),
  };
}

function trimFailedTurnRecord(record: ChatFailedTurnRecord): ChatFailedTurnRecord {
  let outputs = [...record.outputs];
  let toolResults = [...record.toolResults];
  let toolCalls = [...record.toolCalls];
  const size = (candidate: ChatFailedTurnRecord): number => {
    try {
      return JSON.stringify(candidate).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  while (size({ ...record, outputs, toolResults, toolCalls }) > FAILED_TURN_RECORD_MAX_JSON_CHARS) {
    // Keep the newest evidence: old shell receipts are the least useful when a turn is unusually noisy.
    if (outputs.length > 0) outputs = outputs.slice(1);
    else if (toolResults.length > 0) toolResults = toolResults.slice(1);
    else if (toolCalls.length > 0) toolCalls = toolCalls.slice(1);
    else break;
  }
  let candidate = { ...record, outputs, toolResults, toolCalls };
  if (size(candidate) <= FAILED_TURN_RECORD_MAX_JSON_CHARS) return candidate;
  // A direct caller may provide many bounded rows whose argument objects still fill the budget.
  // Keep the call identity/digest, but never let arguments defeat the durable record cap.
  candidate = {
    ...candidate,
    toolCalls: candidate.toolCalls.map((call) => Object.fromEntries(Object.entries(call).filter(([key]) => key !== "arguments")) as typeof call)
  };
  return candidate;
}

export async function checkpointCompletedTurn(input: CompletedTurnCheckpointInput): Promise<CompletedTurnCheckpointResult> {
  if (input.reuseExistingUser !== true || !hasReusableUserRow(input.history, input.transcriptUserContent)) {
    input.history.push(withChatTurnAuthor(withTurnOrigin({ role: "user", content: input.transcriptUserContent }, ownField(input, "rowTag")), ownField(input, "userId")));
  }
  const onlyReads = ownField(input, "onlyReads") ?? (() => false);
  dropAnsweredTurnWork(input.history, input.transcriptUserContent, onlyReads);
  const steps = stepRows(ownField(input, "steps") ?? { calls: [], results: [] });
  input.history.push(...(ownField(input, "shownBefore") ?? []), answerRow(input.assistantContent, steps, onlyReads));
  const transcript = await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
  const sessionFields = !transcript.saved && transcript.warning !== undefined ? { sessionWarning: transcript.warning } : {};

  if (
    input.correction !== undefined || isOfDeletedChat(input.memory, input.sessionId) // deleted while the answer was under way
    || input.userId !== undefined
    || (input.skipQuestionOnlyWorkspaceMemory === true && isQuestionOnlyUserInput(input.userInputForMemory))
  ) {
    return { memoryRecorded: false, memorySkipped: true, ...sessionFields };
  }

  try {
    const entry: Parameters<MemoryStore["put"]>[0] = {
      // Project memory is intentionally session-independent: later sessions in the same workspace
      // should recall the fact, while other workspaces remain isolated by workspaceId matching.
      scope: "workspace",
      agentId: input.agentId,
      workspaceId: input.projectId,
      // Keep the existing text/known-value pass, then sweep JSON-spelled private-key bodies from the
      // original input. Decode only the serializer's outer string so ordinary prose/JSON stays unchanged.
      content: JSON.parse(stringifyRedacted(input.userInputForMemory, await knownSecretValues())) as string,
      tags: ["conversation", "project"],
      importance: 0.4,
      metadata: {
        runId: input.runId,
        sessionId: input.sessionId,
        projectId: input.projectId,
        [CHECKPOINT_SOURCE_METADATA_KEY]: CHECKPOINT_SOURCE_METADATA_VALUE
      }
    };
    assertHeldSecretAdmission();
    let record: MemoryRecord | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        record = await input.memory.put(entry);
        break;
      } catch (err) {
        lastError = err;
        const code = err && typeof err === "object" ? Object.getOwnPropertyDescriptor(err, "code")?.value : undefined;
        if (code !== "MEMORY_LOCK_TIMEOUT" || attempt >= 3) throw err;
        const backoffMs = Math.floor((100 * (attempt + 1)) * (0.5 + Math.random()));
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
    if (record === undefined) throw lastError ?? new Error("project memory write failed");
    await deleteOlderCheckpointCopies(input.memory, record).catch(() => undefined);
    return { memoryRecorded: true, memorySkipped: false, record, ...sessionFields };
  } catch (error) {
    const code = error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
    const memoryWarning = code === "MEMORY_LOCK_TIMEOUT"
      ? "not saved to project memory: the project is busy"
      : error instanceof Error && error.name === "MemoryFileReadOnlyError" ? "not saved to project memory: the memory file is only read" : error instanceof Error && error.name === "MemoryFileHeldError" ? "not saved to project memory: the memory file is held" : error instanceof Error && memoryFolderRefused(error.message) ? "not saved to project memory: its folder is not writable" : "not saved to project memory: write failed";
    return { memoryRecorded: false, memorySkipped: false, memoryWarning, ...sessionFields };
  }
}

const CHECKPOINT_METADATA_KEYS = ["runId", "sessionId", "projectId", CHECKPOINT_SOURCE_METADATA_KEY];
const CHECKPOINT_ABSENT_IDENTITIES = ["sessionId", "ownerId", "orgId"] as const;
// Cleanup reads MemoryRecord fields only when owned (check:no-proto-reads).
// The metadata marker and tag entries have their own guards below.
const own = <K extends keyof MemoryRecord>(record: MemoryRecord, key: K): MemoryRecord[K] | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

function readFreshCheckpoint(record: MemoryRecord) {
  const metadata = own(record, "metadata");
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const marker = Object.hasOwn(metadata, CHECKPOINT_SOURCE_METADATA_KEY)
    ? metadata[CHECKPOINT_SOURCE_METADATA_KEY] : undefined;
  const tags = own(record, "tags");
  const id = own(record, "id");
  const timestamp = own(record, "createdAt");
  if (
    marker !== CHECKPOINT_SOURCE_METADATA_VALUE || own(record, "scope") !== "workspace" ||
    // Missing own tenant ids are ineligible, even when both records lack the same field.
    typeof own(record, "agentId") !== "string" || typeof own(record, "workspaceId") !== "string" ||
    typeof own(record, "content") !== "string" || typeof id !== "string" || typeof timestamp !== "string" ||
    own(record, "kind") !== undefined || own(record, "importance") !== 0.4 ||
    !Array.isArray(tags) || tags.length !== 2 ||
    (Object.hasOwn(tags, 0) ? tags[0] : undefined) !== "conversation" ||
    (Object.hasOwn(tags, 1) ? tags[1] : undefined) !== "project" ||
    CHECKPOINT_ABSENT_IDENTITIES.some((key) => Object.hasOwn(record, key))
  ) return undefined;
  const metadataKeys = Object.keys(metadata);
  // The store's put gate may add memoryGuard for masking/findings, and the chat its place. No other extra key is a fresh
  // checkpoint field: an unexpected store stamp must not authorize cleanup of curated history.
  if (!CHECKPOINT_METADATA_KEYS.every((key) => Object.hasOwn(metadata, key)) ||
    !metadataKeys.every((key) => CHECKPOINT_METADATA_KEYS.includes(key) || key === "memoryGuard" || key === RAN_AT)) return undefined;
  const createdAt = Date.parse(timestamp);
  return Number.isFinite(createdAt) ? { id, createdAt, metadataKeys, ranAt: placeOfRecord(record) } : undefined;
}

async function deleteOlderCheckpointCopies(memory: MemoryStore, record: MemoryRecord): Promise<void> {
  try {
    const reference = readFreshCheckpoint(record);
    if (reference === undefined) return;
    const listed = await memory.list("workspace", { identity: record }); // as the writer of this checkpoint
    // Include our own write, even if list omitted it, but prefer its listed state if it was rewritten.
    const candidates = listed.some((candidate) => own(candidate, "id") === reference.id) ? listed : [...listed, record];
    const eligible: { id: string; createdAt: number }[] = [];
    for (const candidate of candidates) {
      // Both sides must have the fresh stored shape, including own string agent/workspace ids.
      const entry = readFreshCheckpoint(candidate);
      if (
        entry === undefined ||
        own(candidate, "agentId") !== own(record, "agentId") ||
        own(candidate, "workspaceId") !== own(record, "workspaceId") ||
        own(candidate, "content") !== own(record, "content") ||
        entry.ranAt !== reference.ranAt || // said here and at a provider: two
        entry.metadataKeys.length !== reference.metadataKeys.length ||
        !reference.metadataKeys.every((key) => entry.metadataKeys.includes(key))
      ) continue;
      eligible.push(entry);
    }
    // "Newest" is the maximum (createdAt, id), not publication order. Under clock rollback a later
    // put can lose. Every writer elects the same maximum and may retire its own lower-order write.
    const maximum = eligible.reduce<(typeof eligible)[number] | undefined>((max, entry) =>
      max === undefined || entry.createdAt > max.createdAt ||
        (entry.createdAt === max.createdAt && entry.id > max.id) ? entry : max, undefined);
    if (maximum === undefined) return;
    for (const candidate of eligible) {
      if (candidate.createdAt === maximum.createdAt && candidate.id === maximum.id) continue;
      try {
        await memory.delete(candidate.id, { identity: record });
      } catch {
        // Cleanup is best-effort for each copy; a failed delete must not stop the remaining attempts.
      }
    }
  } catch {
    // Cleanup never changes the successful put's result or its stored, masked record, even if retired.
  }
}

// ---- (creation-time turn author): appended so no line above moves ----
import { ownField } from "../own-fields.js";
import { withChatTurnAuthor } from "./session-controls.js";
import { memoryFolderRefused } from "../memory-file-problem.js";
import { withTurnOrigin } from "./transcript-turns.js"; import { isOfDeletedChat } from "./deleted-chat-memory.js";
import { RAN_AT } from "./places-of-words.js"; import { placeOfRecord } from "./words-of-chats.js";

/** For a refusal that does not say how long a request may be. */
const SMALL_WINDOW_TOKENS = 32_000;
const CHARS_PER_TOKEN = 4;

/**
 * How many characters of a stopped turn's steps go to `model`. A provider can allow less than the chat believes: a model on the
 * person's own server, an address in between. Core cannot cut these steps, since they are no part of the running turn, so then
 * every `/continue` would be refused. The refusal stays in the chat with the provider's words: from then on the steps take a third
 * of what it allows, and a quarter as much for each further refusal in a row. Another model is asked for itself.
 */
export function charsForSteps(history: readonly Message[], model: string): number {
  const allowed: number[] = [];
  let inARow = 0;
  let most = 0;
  for (const row of history) {
    if (row.role !== "assistant") continue;
    const failed = chatFailedTurnOf(row);
    if (failed === undefined || ownField(failed, "model") !== model || !isContextWindowFullError(failed.error)) {
      inARow = 0;
      continue;
    }
    inARow += 1;
    most = Math.max(most, inARow);
    const tokens = tokensAllowed(failed.error);
    if (tokens !== undefined) allowed.push(tokens);
  }
  if (most === 0) return Infinity;
  const tokens = allowed.length === 0 ? SMALL_WINDOW_TOKENS : Math.min(...allowed);
  return Math.floor((tokens * CHARS_PER_TOKEN) / 3 / 4 ** (most - 1));
}

/**
 * The way on after such a refusal, for a chat that holds steps. The older messages can be what is too long, so the other ways stay
 * behind it. `hasRun`: this turn had steps, too.
 */
export const nextWithFewerSteps = (history: readonly Message[], hasRun: boolean, error: string, goOn: string): string | undefined =>
  isContextWindowFullError(error) && (hasRun || history.some((row) => turnWorkOf(row) !== undefined))
    ? `Next: ${goOn}. Fewer of the finished steps go along then. If that is still too long, /compact or /rewind shortens the chat, and /new starts a fresh one.`
    : undefined;

/** The card of the failure with that way on in place of its own. */
export function withNext(card: string, next: string | undefined): string {
  if (next === undefined) return card;
  const [headline = "", ...rest] = card.split("\n");
  return [headline, next, ...rest.filter((line) => !line.startsWith("Next: "))].join("\n");
}
