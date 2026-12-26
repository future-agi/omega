/**
 * What the run of one helper tells the screen while it works: the steps that really run, what it asks another helper
 * and what it hears back. Observation only: a watcher that throws, or none at all, changes nothing about the helper.
 *
 * Arguments and results are taken apart here, while they are still what the model and the tool gave. The screen gets
 * plain texts only, so that cleaning a text is the last thing that happens to it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ToolCall, ToolResult } from "@omega/core";
import { salientToolDetail } from "../chat/tui/tool-format.js";
import { ownField } from "../own-fields.js";

/** Whose run it is: the team (core's node id), the helper and its part, with the task to tell two of the same name apart. */
export interface WatchedHelper {
  /** The run of an elastic team: the helpers of all such teams have the same ids. */
  readonly runId?: string;
  readonly teamId?: string;
  readonly memberId: string;
  readonly partId?: string;
  readonly task: string;
  /** The background task in whose run it works, by its id; that task itself has it too. */
  readonly lane?: string;
}

export interface StepWords {
  /** `reading`, `running`. */
  readonly doing: string;
  /** `read`, `ran`. */
  readonly did: string;
  /** What it is about, bare: a command, a file, a word. */
  readonly subject: string;
}

interface Step {
  readonly at: number;
  readonly of: WatchedHelper;
  readonly id: string;
  readonly words: StepWords;
  /** The file it changes. */
  readonly file?: string;
}

interface Ask {
  readonly at: number;
  readonly of: WatchedHelper;
  readonly id: string;
  /** The helper that is asked, by its id. */
  readonly to: string;
  readonly question: string;
  /** What the one who asks says it knows already. */
  readonly context: string;
}

/** The "run" of a plan: its tasks are background tasks and teams. */
export const PLAN_RUN = "background";

export type TeamWatchEvent =
  /** A team is being put together: which way, and the limits that way sets, so the screen never has to know one by itself. */
  | {
      readonly kind: "forming";
      readonly at: number;
      /** This announcement, for the end of it. */
      readonly way?: string;
      /** The run it is for, where that is known before it begins; without it the next run that nobody announced. */
      readonly runId?: string;
      /** Whether the helpers of this way can ask each other. */
      readonly talk: boolean;
      /** How long one helper may take. */
      readonly helperLimitMs?: number;
      /** How long all of them together may take, from `at` on. */
      readonly teamLimitMs?: number;
      /** The background task that puts it together, by its id; without it the message does. */
      readonly lane?: string;
      /** It does one task of a plan. */
      readonly planned?: true;
    }
  /** The work announced as `way` is over: a team that has not begun by now never will, and its limits are nobody's. */
  | { readonly kind: "forming-over"; readonly at: number; readonly way: string }
  /** A run has cut its job into this many tasks; a new cut takes the place of the one before. {@link PLAN_RUN} for a plan. */
  | {
      readonly kind: "tasks";
      readonly at: number;
      readonly runId: string;
      readonly tasks: number;
      readonly lane?: string;
    }
  /** A background task begins, or begins again. It goes on when the message that started it has ended. */
  | {
      readonly kind: "lane";
      readonly at: number;
      readonly id: string;
      readonly role: string;
      readonly task: string;
      /** Who started it: `you` with a command, or Omega for your message. */
      readonly by: "you" | "omega";
    }
  /** The background tasks of a chat make their first request one after the other: now it is the turn of this one. */
  | { readonly kind: "lane-turn"; readonly at: number; readonly id: string }
  /** `text` is its result, or why it failed. */
  | {
      readonly kind: "lane-end";
      readonly at: number;
      readonly id: string;
      /** `stopped`: the person asked for it. `closed`: Omega was closed while it worked. */
      readonly how: "done" | "failed" | "stopped" | "closed";
      readonly text: string;
    }
  /** A step has really begun: it was allowed and runs now. */
  | ({ readonly kind: "step" } & Step)
  | ({ readonly kind: "step-end"; readonly ok: boolean; readonly output: string } & Step)
  | ({ readonly kind: "ask" } & Ask)
  /** `reply` is the answer, or why there is none. */
  | ({ readonly kind: "ask-end"; readonly ok: boolean; readonly reply: string } & Ask)
  /** All that a helper wrote as its result. */
  | {
      readonly kind: "result";
      readonly at: number;
      readonly of: WatchedHelper;
      readonly text: string;
    }
  /** What the provider reported for one request; without `of` it was one of Omega itself. */
  | {
      readonly kind: "usage";
      readonly at: number;
      readonly of?: WatchedHelper;
      readonly model: string;
      /** Undefined when the provider did not say. */
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cachedTokens: number;
      /** Undefined when there is no price for it. */
      readonly usd?: number;
      /** A sign-in pays for it. */
      readonly planPays?: true;
    };

export type TeamWatch = (event: TeamWatchEvent) => void;

const running = new AsyncLocalStorage<{
  readonly of: WatchedHelper;
  readonly ends?: AbortSignal | undefined;
}>();

/**
 * Runs a helper: what is asked and what is counted on the way is known to be its own. `ends` is the signal that ends its
 * run. A helper that a background task starts belongs to that task.
 */
export function asHelper<T>(of: WatchedHelper, run: () => T, ends?: AbortSignal): T {
  const lane = of.lane ?? currentHelper()?.lane;
  return running.run({ of: lane === undefined ? of : { ...of, lane }, ends }, run);
}

/** The helper the code works for now, for words on the screen only: it decides nothing. */
export function currentHelper(): WatchedHelper | undefined {
  return running.getStore()?.of;
}

/** `owner` for a question to the person: it ends with the run of the helper that asks too, and nobody can answer it afterwards. */
export function untilHelperEnds(owner: AbortSignal | undefined): AbortSignal | undefined {
  const ends = running.getStore()?.ends;
  if (ends === undefined || ends === owner) return owner;
  return owner === undefined ? ends : AbortSignal.any([owner, ends]);
}

/** Whose request it was: an answer to another helper is made in the run of the one who asks, and belongs to the one who answers. */
export function helperOfRequest(agentId: string): WatchedHelper | undefined {
  const helper = currentHelper();
  const answers = /^worker-(.+)$/u.exec(agentId)?.[1];
  return helper === undefined || answers === undefined || answers === helper.memberId
    ? helper
    : {
        memberId: answers,
        task: "",
        ...(helper.teamId !== undefined ? { teamId: helper.teamId } : {}),
        ...(helper.lane !== undefined ? { lane: helper.lane } : {}),
      };
}

/** What a step is called while it runs and afterwards. A tool that is not named here is "using X" and "used X". */
const STEP_VERBS: ReadonlyMap<string, readonly [doing: string, did: string]> = new Map(
  (
    [
      [
        ["file_read", "read_file", "cat"],
        ["reading", "read"],
      ],
      [
        ["file_write", "write_file", "create_file"],
        ["writing", "wrote"],
      ],
      [
        ["file_edit", "edit_file", "str_replace", "apply_patch", "patch"],
        ["changing", "changed"],
      ],
      [
        ["file_delete", "delete_file", "rm"],
        ["deleting", "deleted"],
      ],
      [["file_move"], ["moving", "moved"]],
      [
        ["file_list", "list_files", "ls"],
        ["listing", "listed"],
      ],
      [
        ["file_search", "find_files", "glob", "grep", "search_files", "ripgrep"],
        ["searching", "searched"],
      ],
      [
        ["terminal_exec", "shell", "bash", "run_command", "exec"],
        ["running", "ran"],
      ],
      [["web_search"], ["searching the web for", "searched the web for"]],
      [
        ["web_fetch", "web_scrape", "fetch_url"],
        ["opening", "opened"],
      ],
      [["recall"], ["looking up", "looked up"]],
      [["delegate_to_society"], ["starting a team for", "started a team for"]],
      [
        ["wide_research"],
        [
          "answering many things from what the model knows",
          "answered many things from what the model knows, nothing was looked up",
        ],
      ],
    ] as const
  ).flatMap(([names, verbs]) => names.map((name) => [name, verbs] as const)),
);
const CHANGES_FILES: ReadonlySet<string> = new Set(["writing", "changing", "deleting", "moving"]);
/** The tools with which one helper speaks to another: messages, not steps. */
const TALK_TOOLS: ReadonlySet<string> = new Set(["ask_member", "delegate_to_member"]);

export function stepWords(tool: string, args: unknown): StepWords {
  // Whole: it is cut where its text is cleaned, so that no piece of a saved key is left behind a cut.
  const subject = salientToolDetail(args, Number.POSITIVE_INFINITY);
  const verbs = STEP_VERBS.get(tool.trim().toLowerCase());
  if (verbs === undefined) {
    const name = tool.replace(/[_-]+/gu, " ").trim();
    return { doing: `using ${name}`, did: `used ${name}`, subject };
  }
  return {
    doing: verbs[0],
    did: verbs[1],
    subject: subject === "." && verbs[0] === "listing" ? "this folder" : subject,
  };
}

function objectOf(value: unknown): object {
  if (typeof value === "string") {
    try {
      return objectOf(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return typeof value === "object" && value !== null ? value : {};
}

function textOf(value: unknown, key: string): string {
  const text = ownField(objectOf(value) as Record<string, unknown>, key);
  return typeof text === "string" ? text.trim() : "";
}

/** Where a tool puts the text a person would want to read. */
const TEXT_FIELDS = ["content", "stdout", "output", "text"] as const;

function outputOf(result: ToolResult): string {
  if (!result.ok && result.error !== undefined) return result.error;
  if (typeof result.content === "string") return result.content;
  const text = TEXT_FIELDS.map((field) => textOf(result.content, field)).find((one) => one !== "");
  if (text !== undefined)
    return [text, textOf(result.content, "stderr")].filter((one) => one !== "").join("\n");
  return JSON.stringify(result.content, null, 2) ?? "";
}

/** Hands over all that a helper wrote as its result: core tells the screen the first 200 characters only. */
export function tellResult(watch: TeamWatch | undefined, of: WatchedHelper, text: string): void {
  try {
    watch?.({ kind: "result", at: Date.now(), of, text });
  } catch {
    /* the result itself is not touched */
  }
}

/** Tells the screen something; the work goes on when it cannot hear. */
function tell(watch: TeamWatch | undefined, event: TeamWatchEvent): void {
  try {
    watch?.(event);
  } catch {
    /* the screen misses it */
  }
}

/** From here on the background task `id` works; before that it only waited for its turn. */
export function tellTurn(watch: TeamWatch | undefined, id: string): void {
  tell(watch, { kind: "lane-turn", at: Date.now(), id });
}

/** Says that a team is being put together. What it returns is called when that work is over, whether a team came of it or not. */
export function announceTeam(
  watch: TeamWatch | undefined,
  forming: Extract<TeamWatchEvent, { readonly kind: "forming" }>,
): () => void {
  const way = randomUUID();
  tell(watch, { ...forming, way });
  return () => tell(watch, { kind: "forming-over", at: Date.now(), way });
}

/** How many parts the task of a run was cut into, where that is known before all of them have begun. */
export function tellTasks(watch: TeamWatch | undefined, runId: string, tasks: number): void {
  tell(watch, { kind: "tasks", at: Date.now(), runId, tasks });
}

/** The hooks a helper's run is given so that a watcher hears of its steps. */
export interface MemberStepHooks {
  readonly onToolExecutionStarted?: (call: ToolCall) => void;
  readonly onToolExecutionSettled?: (
    result: ToolResult,
    context: { readonly call: ToolCall },
  ) => void;
}

export function memberStepHooks(watch: TeamWatch | undefined, of: WatchedHelper): MemberStepHooks {
  if (watch === undefined) return {};
  const tell = (make: () => TeamWatchEvent): void => {
    try {
      watch(make());
    } catch {
      /* the helper goes on */
    }
  };
  const ask = ({ id, arguments: args }: ToolCall): Ask => ({
    at: Date.now(),
    of,
    id,
    to: textOf(args, "memberId"),
    question: textOf(args, "question") || textOf(args, "task"),
    context: textOf(args, "context"),
  });
  const step = ({ id, name, arguments: args }: ToolCall): Step => {
    const words = stepWords(name, args);
    return {
      at: Date.now(),
      of,
      id,
      words,
      ...(CHANGES_FILES.has(words.doing) && words.subject !== "" ? { file: words.subject } : {}),
    };
  };
  return {
    onToolExecutionStarted: (call) =>
      tell(() =>
        TALK_TOOLS.has(call.name) ? { kind: "ask", ...ask(call) } : { kind: "step", ...step(call) },
      ),
    onToolExecutionSettled: (result, { call }) =>
      tell(() =>
        TALK_TOOLS.has(call.name)
          ? {
              kind: "ask-end",
              ...ask(call),
              ok: result.ok,
              reply: result.ok
                ? textOf(result.content, "reply") || outputOf(result)
                : outputOf(result),
            }
          : { kind: "step-end", ...step(call), ok: result.ok, output: outputOf(result) },
      ),
  };
}
