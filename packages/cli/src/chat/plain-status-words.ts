/**
 * `/cost`, `/context` and `/status` for a person: what was used, what the model reads next, and what to do about it. A row
 * that nobody can act on is left out. A script (`--json`, `-p`, a pipe) and `/verbose` keep every row of cost-surface.ts and
 * status-formatters.ts, byte for byte.
 */
import { nameOnScreen } from "./terminal-text-sanitizer.js";
import { contextLeft, contextShare } from "./context-left.js";
import type { ChatCostSnapshot } from "./cost-surface.js";
import { goOnCommand } from "./go-on-command.js";
import { effectiveChatEffort } from "./operator-effort.js";
import { LEVEL_NAMES } from "./plain-mode-words.js";
import type { ChatProjectInstructionStatus } from "./project-instructions.js";
import type { ChatRequestKind, ChatRequestLedgerRow } from "./request-ledger.js";
import { formatChatModelLabel, requestedModelName } from "./session-model-label.js";
import {
  CONTEXT_TRANSCRIPT_TURNS,
  renderContextMemoryBlockLines,
  type ChatContextMemoryBlocks,
  type ChatContextSnapshot,
  type ChatSessionStatus,
} from "./status-formatters.js";
import type { TurnOutcomes } from "./turn-outcomes.js";

const count = (value: number): string => value.toLocaleString("en-US");
const some = (value: number, one: string, many = `${one}s`): string =>
  `${count(value)} ${value === 1 ? one : many}`;
const block = (rows: readonly string[]): string =>
  `\n${rows.map((row) => `  ${row}`).join("\n")}\n`;

interface Used {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
  readonly unpricedTurns?: number;
  readonly unpricedReasons?: readonly string[];
}

/** `12,340 tokens in · 2,114 out · about $0.0139`, or why there is no price. */
function used(cost: Used): string {
  if (cost.inputTokens === 0 && cost.outputTokens === 0 && !cost.priced) {
    return "no tokens counted yet";
  }
  const reasons = (cost.unpricedReasons ?? []).join("; ");
  const without = cost.unpricedTurns ?? 0;
  const price = cost.priced
    ? `${dollars(cost.usd)}${without > 0 ? `, and ${some(without, "message")} without a price` : ""}`
    : reasons.length > 0
      ? reasons
      : "price unknown for this model";
  return `${tokens(cost)} · ${price}`;
}

const tokens = (cost: { readonly inputTokens: number; readonly outputTokens: number }): string =>
  `${count(cost.inputTokens)} tokens in · ${count(cost.outputTokens)} out`;

/** As exact as the script's row: cents from $1, four places below it, and never `$0.0000` for something that cost money. */
function dollars(usd: number): string {
  if (usd === 0) return "$0";
  if (usd > 0 && usd < 0.00005) return "less than $0.0001";
  return `about $${usd.toFixed(usd >= 1 ? 2 : 4)}`;
}

/** `5 sent · 4 answered · 1 stopped`: only what there is. */
function messages(outcomes: TurnOutcomes): string {
  const { submitted, completed, interrupted, failed } = outcomes;
  const parts: readonly (readonly [number, string])[] = [
    [completed, "answered"],
    [interrupted, "stopped"],
    [failed, "failed"],
  ];
  return [
    `${count(submitted)} sent`,
    ...parts.filter(([number]) => number > 0).map(([number, word]) => `${count(number)} ${word}`),
  ].join(" · ");
}

/** What a request of the last message was for. */
const WORK: Readonly<Record<ChatRequestKind, string>> = {
  lead: "for the answer",
  failover: "after another model did not answer",
  recovery: "to try again",
  compaction: "to sum up older messages",
  "orchestration tool": "for helpers",
  helper: "for checks",
};

interface Requests {
  readonly kind: ChatRequestKind;
  readonly model: string;
  readonly rows: ChatRequestLedgerRow[];
}

/** The requests of the last message, those of one model and one purpose together. */
function lastMessage(requests: readonly ChatRequestLedgerRow[]): readonly string[] {
  const groups = new Map<string, Requests>();
  for (const row of requests) {
    const key = `${row.kind}\n${row.model}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { kind: row.kind, model: row.model, rows: [row] });
    else group.rows.push(row);
  }
  const lines = [...groups.values()].map(({ kind, model, rows }) => {
    const unfinished = rows.filter((row) => row.completed === false).length;
    const what = `${some(rows.length, "request")} to ${model} ${WORK[kind]}`;
    return [
      what,
      summed(rows),
      ...(unfinished > 0 ? [`${count(unfinished)} not finished`] : []),
    ].join(" · ");
  });
  if (lines.length === 0) return [];
  if (lines.length === 1) return [`last message: ${lines[0]}`];
  return [`last message: ${some(requests.length, "request")}`, ...lines.map((line) => `  ${line}`)];
}

function summed(rows: readonly ChatRequestLedgerRow[]): string {
  const total = (read: (row: ChatRequestLedgerRow) => number | undefined): number =>
    rows.reduce((sum, row) => sum + (read(row) ?? 0), 0);
  const line = tokens({
    inputTokens: total((row) => row.inputTokens),
    outputTokens: total((row) => row.outputTokens),
  });
  // A sum with a request of unknown price in it would read as the whole price.
  return rows.every((row) => row.costUsd !== undefined)
    ? `${line} · ${dollars(total((row) => row.costUsd))}`
    : line;
}

/** Whose part of the chat's tokens a row counts. The chat's own part is what the other rows leave. */
function childName(id: string): string {
  if (id === "btw") return "/btw questions";
  return id.startsWith("bg-") ? `background task ${id}` : id === "other" ? "other work" : id;
}

export function costForPerson(cost: ChatCostSnapshot): string {
  const saved = cost.cacheSavingsUsd ?? 0;
  const children = (cost.children ?? []).filter(
    (child) => child.id !== "foreground" && (child.inputTokens > 0 || child.outputTokens > 0),
  );
  return block([
    `this chat: ${used(cost)}`,
    ...children.map((child) => `  ${childName(child.id)}: ${used(child)}`),
    ...(cost.outcomes !== undefined && cost.outcomes.submitted > 0
      ? [`your messages: ${messages(cost.outcomes)}`]
      : []),
    ...lastMessage(cost.requests ?? []),
    ...(saved > 0
      ? [`saved: ${dollars(saved)}, because the provider kept what it had read before`]
      : []),
    ...(cost.priced ? ["The price is an estimate. What counts is the bill of your provider."] : []),
  ]);
}

/** `left`: how much is left in the words of the row at the bottom, where there is one; else it is counted here. Empty: nobody knows how large the window is. */
export function contextForPerson(
  snapshot: ChatContextSnapshot,
  memoryBlocks?: ChatContextMemoryBlocks,
  project?: ChatProjectInstructionStatus,
  left?: string,
): string {
  const { budget, pinnedContexts } = snapshot;
  const isUnknown = left === "";
  const window = isUnknown ? undefined : snapshot.contextWindow?.tokens;
  const parts: readonly (readonly [string, number])[] = [
    ["this chat", budget.estimatedHistoryTokens],
    ["what Omega can use", budget.estimatedToolSchemaTokens ?? 0],
    ["instructions", budget.estimatedSystemPromptTokens ?? 0],
  ];
  const largestFirst = [...parts].sort(([, one], [, other]) => other - one);
  const together = parts.reduce((sum, [, tokens]) => sum + tokens, 0);
  const room = isUnknown
    ? "nothing says how much this model can read at once; omega models edit <id> --context 200k sets it"
    : (left ?? (window === undefined ? undefined : contextLeft(together, window)));
  const files = ownInstructionFiles(project);
  const summary = summaryOf(snapshot);
  const hasBlocks = memoryBlocks?.error !== undefined || (memoryBlocks?.blocks?.length ?? 0) > 0;
  return block([
    ...(room === undefined ? [] : [room]),
    `counted roughly: ${largestFirst.map(([name, tokens]) => `${name} ${window === undefined ? `${count(tokens)} tokens` : share(tokens, window)}`).join(" · ")}`,
    ...(summary === undefined ? [] : [summary]),
    ...(files === undefined ? [] : [files]),
    ...(snapshot.historyMessages > KEPT_BY_COMPACT
      ? ["/compact shortens the chat: a summary takes the place of older messages."]
      : []),
    ...(pinnedContexts.length === 0
      ? []
      : [
          "In view with every message:",
          ...pinnedContexts.map(
            (pin) =>
              `  ${pin.path}${pin.mode === "read-only" ? " (only to read)" : ""} · /drop ${pin.path} takes it out`,
          ),
        ]),
    ...(memoryBlocks !== undefined && hasBlocks
      ? renderContextMemoryBlockLines(memoryBlocks).map((line) => line.slice(2))
      : []),
  ]);
}

function share(tokens: number, window: number): string {
  const percent = contextShare(tokens, window);
  return percent === 0 && tokens > 0 ? "under 1%" : `${percent}%`;
}

/** The last messages stay as they are, so in a shorter chat `/compact` has nothing to do. */
const KEPT_BY_COMPACT = 4;

/** The project's own files are the part of the instructions that a person can shorten. */
function ownInstructionFiles(
  project: ChatProjectInstructionStatus | undefined,
): string | undefined {
  const files = (project?.sources ?? [])
    .filter((source) => source.included && source.kind === "file")
    .map((source) => source.title);
  if (files.length === 0) return undefined;
  return files.length > 2
    ? `instructions of your own: ${some(files.length, "file")}, /instructions shows them`
    : `instructions of your own: ${files.join(" and ")}`;
}

function summaryOf(snapshot: ChatContextSnapshot): string | undefined {
  const turns = snapshot[CONTEXT_TRANSCRIPT_TURNS];
  if (turns === undefined || turns.summaries === 0) return undefined;
  const earlier =
    turns.uncountedSummaries === 0 ? some(turns.summarized, "earlier message") : "earlier messages";
  return `${some(turns.live, "message")} as written, and a summary of ${earlier} · /history shows it`;
}

/** What only `/status` for a person says beside the facts that a script gets too. */
export interface StatusForPerson {
  readonly version: string;
  readonly branch?: string | undefined;
  readonly isTrusted: boolean;
  /** How much context is left, in the words of the row at the bottom. */
  readonly context?: string | undefined;
  readonly backgroundTasks: number;
}

/** At most ten rows: what a person asks for. `/verbose` and a script show all of it (`formatStatusSurface`). */
export function statusForPerson(status: ChatSessionStatus): string {
  const { cost, forPerson, operator, profile, sandbox } = status;
  const goOn = goOnCommand();
  const model = formatChatModelLabel(
    status.model,
    requestedModelName(status.model, status.requestedModel),
  );
  const isUnconfined =
    sandbox !== undefined &&
    operator.permissionMode !== "plan" &&
    sandbox.shell.writeConfinement !== "enforced";
  return block([
    `model: ${model} from ${status.provider}, ${effectiveChatEffort(operator)} effort`,
    `Omega ${LEVEL_NAMES[operator.permissionMode ?? "default"]} · /mode changes that`,
    ...(isUnconfined ? ["Commands can change files outside this folder."] : []),
    `folder: ${[
      nameOnScreen(status.workspaceRoot),
      ...(forPerson?.branch === undefined ? [] : [`branch ${nameOnScreen(forPerson.branch)}`]),
      ...(forPerson?.isTrusted === false ? ["not trusted, /trust changes that"] : []),
    ].join(", ")}`,
    ...((forPerson?.context ?? "") === "" ? [] : [forPerson!.context!]),
    `money: ${[
      money(cost),
      ...(status.monthlyQuota === undefined
        ? []
        : [
            `$${status.monthlyQuota.remainingUsd.toFixed(2)} of $${status.monthlyQuota.ceilingUsd.toFixed(2)} left this month`,
          ]),
    ].join(" · ")}`,
    ...((forPerson?.backgroundTasks ?? 0) > 0
      ? [`runs now: ${some(forPerson!.backgroundTasks, "background task")} · /tasks shows them`]
      : []),
    ...(forPerson === undefined
      ? []
      : [
          `Omega ${forPerson.version}${profile === undefined || profile.name === "default" ? "" : `, profile ${profile.name}`}`,
        ]),
    `to come back to the last chat here: ${goOn.command}`,
    ...(goOn.note === "" ? [] : [goOn.note]),
  ]);
}

/** `about $0.0139 · 48,210 tokens in, 1,920 out`: what a person asks for first. */
function money(cost: Used): string {
  if (cost.inputTokens === 0 && cost.outputTokens === 0 && !cost.priced) return "nothing used yet";
  const [read, written, ...price] = used(cost).split(" · ");
  return `${price.join(" · ")} · ${read}, ${written}`;
}
