/**
 * Swarms that go on beside the chat. In the full-screen chat a swarm whose agents only read does not hold the answer: the call
 * gives back `started` as soon as its first agent works, so a second swarm begins right after the first, and the person can
 * write meanwhile. What the swarms find comes back in a turn of its own (swarm-results.ts).
 *
 * What such a swarm may do stays what it was when it began (beside-scope.ts): its agents ask through the same gate, with the
 * same cards, for the message that started them, and never for a later one. A swarm that writes files, a swarm inside a swarm,
 * one that Omega starts without a message of the person, and every swarm of a script or of the line chat hold the answer.
 */
import path from "node:path";
import {
  OMEGA_FAN_OUT_MAX_CONCURRENCY,
  type JsonObject,
  JsonValue,
  SocietyTreeStreamEvent,
  ToolDefinition,
  ToolExecutionContext,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { currentHelper, type TeamWatchEvent } from "../society/member-watch.js";
import { helpersOnlyRead, memberReadOnlyMcpTools } from "../society/tool-member-runner.js";
import { howManyAtOnce } from "../society/how-many-at-once.js";
import { isConversationalTurn } from "../society/engagement-gate.js";
import { askedAtOnce, autoDecomposeFanOutCall, isPureChitchatTask } from "./named-parts.js";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import {
  type BesideScope,
  besideNow,
  editModeBeside,
  type FrozenWritingScope,
  type KeepsForMessage,
  runBeside,
} from "./beside-scope.js";
import { classifyBesideTeam, writingFilesOfCall } from "./writing-team.js";
import type { ChatDelegateSocietyWiring } from "./delegate-society-wiring.js";
import { partGoals } from "./delegate-parts.js";
import { askingAsLane } from "./lane-approval-origin.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { insideBackgroundLane, outsideBackgroundLane } from "./reduced-run-stop.js";
import { SWARM_TASK, type SwarmResults } from "./swarm-results.js";

/** What the full-screen chat gives, so that a swarm can go on beside it. */
export interface BesideTheChat {
  /** The answer that is written now is to words that the person typed, and they are there to answer a question. */
  readonly mayBegin: () => boolean;
  /** True during the automatic follow-up turn triggered when beside swarms finish (`SWARMS_HAVE_ENDED`). */
  readonly isSwarmsEndedTurn?: () => boolean;
  readonly start: ChatBackgroundRuntime["startExternalLane"];
  /** Runs what goes on beside the turns: it stays the work of this chat, and at the place where the model is now. */
  readonly asWorkOf: <T>(chat: string, work: () => T) => T;
  /** Where the model of the chat is (words-of-chats.ts). */
  readonly place: () => string;
  readonly level: () => ChatPermissionMode;
  readonly isTrusted: () => boolean;
  /** Whatever keeps something for one message of the person. */
  readonly keepers: () => readonly KeepsForMessage[];
  /** What stands in the state that `keepers` gave: whether anything of the person's was read, and where a secret was. */
  readonly reads: () => { readonly hasRead: boolean; readonly secrets?: string };
  readonly results: Pick<SwarmResults, "add">;
}

/** The wiring of the swarm that asks, in place of the chat's. */
export const wiringBeside = (
  chats: ChatDelegateSocietyWiring | undefined,
): ChatDelegateSocietyWiring | undefined =>
  (besideNow()?.wiring as ChatDelegateSocietyWiring | undefined) ?? chats;

/** The parts name no file to write and no work that changes something. */
function onlyReads(input: JsonObject): boolean {
  const parts = ownField(input, "children");
  return (Array.isArray(parts) ? parts : []).every((part) => {
    if (part === null || typeof part !== "object" || Array.isArray(part)) return true;
    const files = ownField(part, "files");
    return (
      (files === undefined || (Array.isArray(files) && files.length === 0)) &&
      !/^(?:implement|fix|package)$/u.test(String(ownField(part, "role") ?? ""))
    );
  });
}

/** One browser belongs to the chat: two who turn its pages at the same time read the wrong ones. */
const isShared = ({ name }: Pick<ToolDefinition, "name">): boolean => name.startsWith("browser_");

const STARTED =
  "The swarm works beside the chat now and is not finished: nothing of what it finds is known yet. Do not wait for it, do not look at its state and do not start it again. When you have started everything the person asked for, end your answer with one or two short sentences: what each swarm looks at, and that the person can keep writing meanwhile. You get what the swarms found in a turn of its own, and answer then.";

const STARTED_WRITING =
  "The writing swarm works beside the chat now in an isolated copy of the folder and is not finished yet. Do not wait for it, do not edit its assigned files while it works, do not call continue_background_task on it, do not ask the person to type 'continue', and do not start it again. When you have started everything the person asked for, end your answer with one or two short sentences: what the agents are building, and that the person can keep chatting meanwhile. When they finish, their files will be brought in and you will automatically get a turn of your own with the full result to finish connecting and checking them.";

/** Bounded cache of completed beside-swarm results per chat, so a follow-up turn cannot re-run the exact same swarm. */
const MAX_COMPLETED_PER_CHAT = 16;
const MAX_COMPLETED_CHATS = 32;

function normalizeKeyPart(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function normalizeRolePart(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

/** Case-sensitive path normalization so distinct files differing only in case never collide on POSIX filesystems. */
function normalizePathEntry(value: string): string {
  const trimmed = value.trim().replace(/\\/gu, "/");
  if (trimmed === "") return "";
  const normalized = path.posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

function normalizePathList(raw: unknown): string[] {
  const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return items
    .filter((entry): entry is string => typeof entry === "string")
    .map(normalizePathEntry)
    .filter((entry) => entry !== "")
    .sort();
}

export interface SwarmCallSignatureOptions {
  /** Resolved destination folder (for example from `places.of(input)` or `workspaceRoot`). */
  readonly targetFolder?: string;
  /** Resolved assigned file paths for a writing swarm (from `writingFilesOfCall`). */
  readonly allowedFiles?: readonly string[];
}

export function swarmCallSignature(input: JsonObject, options?: SwarmCallSignatureOptions): string {
  const lp = (s: string): string => `${s.length}:${s}`;
  const task = normalizeKeyPart(String(ownField(input, "task") ?? ""));
  const folder = normalizePathEntry(String(ownField(input, "folder") ?? ""));
  const newFolder = normalizePathEntry(String(ownField(input, "newFolder") ?? ""));
  const targetFolder =
    options?.targetFolder !== undefined ? normalizePathEntry(options.targetFolder) : "";
  const allowedFiles = normalizePathList(options?.allowedFiles);
  const topScope = normalizePathList(ownField(input, "scope"));
  const rawChildren = ownField(input, "children");
  const parts: string[] = [];
  if (Array.isArray(rawChildren)) {
    for (const child of rawChildren) {
      if (child === null || typeof child !== "object" || Array.isArray(child)) continue;
      const goal = normalizeKeyPart(
        String(ownField(child, "goal") ?? ownField(child, "task") ?? ""),
      );
      const role = normalizeRolePart(String(ownField(child, "role") ?? ""));
      const scope = normalizePathList(ownField(child, "scope"));
      const files = normalizePathList(ownField(child, "files"));
      parts.push(
        `${lp(goal)}#${lp(role)}#${scope.length}:${scope.map(lp).join(",")}#${files.length}:${files.map(lp).join(",")}`,
      );
    }
  }
  parts.sort();
  return `${lp(task)}|${lp(folder)}|${lp(newFolder)}|${lp(targetFolder)}|${allowedFiles.length}:${allowedFiles.map(lp).join(",")}|${topScope.length}:${topScope.map(lp).join(",")}|${parts.length}|${parts.join("|")}`;
}

function resolveSwarmSignatureOptions(
  input: JsonObject,
  binding: NonNullable<ReturnType<ChatDelegateSocietyWiring["memberBinding"]>>,
  isWriting: boolean,
  workspaceRoot: string,
): SwarmCallSignatureOptions {
  if (!isWriting || binding.writing === undefined) {
    return { targetFolder: workspaceRoot };
  }
  const wsRoot = binding.writing.copyTools.workspaceRoot;
  const places = binding.writing.places;
  if (places !== undefined) places.open = wsRoot;
  const resolvedPlace = places?.of(input);
  const validPlace =
    resolvedPlace !== undefined && !("why" in resolvedPlace) ? resolvedPlace : undefined;
  const targetFolder = validPlace?.folder ?? wsRoot;
  return {
    targetFolder,
    allowedFiles: writingFilesOfCall(input, targetFolder, validPlace),
  };
}

export class SwarmsBeside {
  /** The end of each swarm that goes on, in the order they began. */
  private readonly live = new Set<Promise<void>>();
  /** How many agents of each of them may work at once. */
  private readonly widths = new Map<object, number>();
  /** Completed beside-swarm results keyed by chat session id and normalized call signature. */
  private readonly completed = new Map<string, Map<string, JsonValue>>();

  private rememberCompleted(chatId: string, signature: string, result: JsonValue): void {
    let entries = this.completed.get(chatId);
    if (entries === undefined) {
      entries = new Map();
    } else {
      this.completed.delete(chatId);
    }
    this.completed.set(chatId, entries);
    while (this.completed.size > MAX_COMPLETED_CHATS) {
      const oldestChat = this.completed.keys().next().value;
      if (oldestChat === undefined) break;
      this.completed.delete(oldestChat);
    }
    entries.delete(signature);
    entries.set(signature, result);
    while (entries.size > MAX_COMPLETED_PER_CHAT) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  /** `tool` with this in front of it: what may not go beside the chat runs in it unchanged. */
  around(tool: ToolDefinition, wiring: ChatDelegateSocietyWiring | undefined): ToolDefinition {
    return {
      ...tool,
      execute: async (rawInput, context) => {
        const chat = wiring?.beside();
        const binding = wiring?.memberBinding();
        const allowReadOnlyMcp = chat?.isTrusted() ?? binding?.trustedWorkspace ?? false;
        const prepared =
          wiring !== undefined &&
          binding !== undefined &&
          besideNow() === undefined &&
          currentHelper() === undefined &&
          !insideBackgroundLane()
            ? resolveBesideFanOutInput(rawInput, context, binding, wiring, allowReadOnlyMcp)
            : { call: rawInput, autoDecomposed: false };
        const input = prepared.call;
        const workspaceRoot = binding?.writing?.copyTools.workspaceRoot ?? process.cwd();
        const teamKind =
          binding === undefined
            ? "foreground"
            : classifyBesideTeam(
                input,
                workspaceRoot,
                binding.writing !== undefined,
                binding.writing?.places,
              );
        if (
          wiring !== undefined &&
          chat !== undefined &&
          binding !== undefined &&
          teamKind !== "foreground" &&
          besideNow() === undefined &&
          currentHelper() === undefined &&
          !insideBackgroundLane() &&
          chat.isSwarmsEndedTurn?.() === true
        ) {
          const signature = swarmCallSignature(
            input,
            resolveSwarmSignatureOptions(input, binding, teamKind === "writing", workspaceRoot),
          );
          const prior = this.completed.get(binding.sessionId)?.get(signature);
          if (prior !== undefined) return prior;
        }
        if (
          wiring === undefined ||
          chat === undefined ||
          binding === undefined ||
          besideNow() !== undefined ||
          currentHelper() !== undefined ||
          insideBackgroundLane() ||
          // A call inside another tool, such as a script, reads its answer itself.
          context.messages === undefined ||
          !chat.mayBegin() ||
          teamKind === "foreground" ||
          !helpersOnlyRead({ ...binding, ...(allowReadOnlyMcp ? { allowReadOnlyMcp: true } : {}) })
        )
          return tool.execute(input, context);
        // All of them together ask no more often than one large swarm may.
        await this.until(() => this.left() > 0, context.signal);
        return context.signal?.aborted === true
          ? tool.execute(input, context)
          : this.begin(
              tool,
              input,
              context,
              wiring,
              chat,
              teamKind === "writing",
              prepared.autoDecomposed,
            );
      },
    };
  }

  /** Waits until `holds`, looking again whenever a swarm has ended. */
  private async until(holds: () => boolean, signal: AbortSignal | undefined): Promise<void> {
    if (holds()) return;
    const stopped = new Promise<void>((resolve) =>
      signal?.addEventListener("abort", () => resolve(), { once: true }),
    );
    while (!holds() && signal?.aborted !== true) await Promise.race([...this.live, stopped]);
  }

  private left(): number {
    let taken = 0;
    for (const width of this.widths.values()) taken += width;
    return OMEGA_FAN_OUT_MAX_CONCURRENCY - taken;
  }

  private async begin(
    tool: ToolDefinition,
    input: JsonObject,
    context: ToolExecutionContext,
    wiring: ChatDelegateSocietyWiring,
    chat: BesideTheChat,
    isWriting = false,
    autoDecomposed = false,
  ): Promise<JsonValue> {
    // All of the chat's that changes with the next message is taken now.
    const binding = wiring.memberBinding()!;
    const holds = chat.keepers().map((keeper) => ({ keeper, ...keeper.hold() }));
    const held = new Map(holds.map((one) => [one.keeper, one.held]));
    const [level, trusted, hooks, began] = [
      chat.level(),
      chat.isTrusted(),
      wiring.taskTreeHooks(),
      Date.now(),
    ];
    const ranAt = chat.place();
    const frozenWritingBase = (() => {
      if (!isWriting || binding.writing === undefined) return undefined;
      const wsRoot = binding.writing.copyTools.workspaceRoot;
      const frozenMode = binding.writing.edits();
      const places = binding.writing.places;
      if (places !== undefined) places.open = wsRoot;
      const resolvedPlace = places?.of(input);
      const validPlace =
        resolvedPlace !== undefined && !("why" in resolvedPlace) ? resolvedPlace : undefined;
      const targetFolder = validPlace?.folder ?? wsRoot;
      return {
        chatId: binding.sessionId,
        mode: frozenMode,
        workspaceRoot: wsRoot,
        allowedFiles: writingFilesOfCall(input, targetFolder, validPlace),
        ...(validPlace !== undefined
          ? {
              folder: validPlace.folder,
              folderName: validPlace.name,
              folderKnown: validPlace.isKnown,
            }
          : {}),
        disclosed: places?.wasShown(input) === true,
      };
    })();
    const frozenWritingTools =
      isWriting && binding.writing !== undefined
        ? {
            ...binding.writing,
            edits: () => editModeBeside(binding.writing!.edits()),
          }
        : binding.writing;
    const ownTools = {
      ...binding,
      trustedWorkspace: trusted,
      ...(frozenWritingTools !== undefined ? { writing: frozenWritingTools } : {}),
      tools: binding.tools.filter((one) => !isShared(one)),
    };
    const readOnlyMcpTools = memberReadOnlyMcpTools(
      ownTools.tools,
      trusted ? { allowReadOnlyMcp: true } : undefined,
    ).map((one) => one.name);
    let formingAtOnce: number | undefined;
    let tasksCount = 0;
    let delegatedAgents = 0;
    const task =
      String(ownField(input, "task") ?? "").trim() || partGoals(input).join("; ") || "agents";
    let hasBegun = (): void => {};
    let isBegun = false;
    const begun = new Promise<"begun">(
      (resolve) =>
        (hasBegun = () => {
          isBegun = true;
          resolve("begun");
        }),
    );
    let end: (result: JsonValue) => void = () => {};
    let fail: (error: unknown) => void = () => {};
    const whole = new Promise<JsonValue>((resolve, reject) => ([end, fail] = [resolve, reject]));
    whole.catch(() => undefined);
    // As long as no agent works it belongs to the answer, and Esc ends it with the answer.
    const early = new AbortController();
    const withAnswer = (): void => {
      if (!isBegun) early.abort(context.signal?.reason);
    };
    context.signal?.addEventListener("abort", withAnswer, { once: true });
    if (context.signal?.aborted === true) withAnswer();
    const reports = (
      id: string,
      text: string,
      isStopped: boolean,
      reads: ReturnType<BesideTheChat["reads"]>,
    ): void => {
      // Before its first agent worked the call itself gives it back.
      if (!isBegun) return;
      chat.results.add(
        {
          chat: binding.sessionId,
          id,
          job: task,
          ranAt,
          text: isStopped ? `The person stopped this swarm before it was done.\n${text}` : text,
          ...reads,
        },
        began,
        isStopped,
      );
    };

    const started = await chat.start({
      target: SWARM_TASK,
      task,
      run: async ({ taskId, signal: task }) => {
        const signal = AbortSignal.any([task, early.signal]);
        let reads: ReturnType<BesideTheChat["reads"]> = { hasRead: true };
        const writingScope: FrozenWritingScope | undefined =
          frozenWritingBase === undefined ? undefined : { id: taskId, ...frozenWritingBase };
        const scope: BesideScope = {
          signal,
          level,
          trusted,
          held,
          ...(writingScope !== undefined ? { writing: writingScope } : {}),
          room: (wanted) => {
            // A second try, and a team inside it, has the room of the first.
            const known = this.widths.get(held);
            if (known !== undefined) return Math.min(wanted, known);
            const width = Math.max(1, Math.min(wanted, this.left()));
            this.widths.set(held, width);
            return width;
          },
          wiring: {
            ...wiring,
            memberBinding: () => ownTools,
            signal: () => signal,
            taskTreeHooks: () => hooks,
            // The tree and the steps in the chat belong to the answer that is written there; the board has this swarm.
            societyTreeSink: () => undefined,
            memberToolResultSink: () => undefined,
            ...toldAs(taskId, wiring, () => hasBegun(), {
              onForming: (atOnce) => {
                formingAtOnce = atOnce;
              },
              onTasks: (tasks) => {
                tasksCount = Math.max(tasksCount, tasks);
              },
              onDelegated: () => {
                delegatedAgents += 1;
              },
            }),
          } satisfies ChatDelegateSocietyWiring,
        };
        try {
          const result = await outsideBackgroundLane(() =>
            askingAsLane(undefined, () =>
              chat.asWorkOf(binding.sessionId, () =>
                runBeside(scope, async () => {
                  try {
                    return await tool.execute(input, { ...context, signal });
                  } finally {
                    reads = chat.reads();
                  }
                }),
              ),
            ),
          );
          end(result);
          if (isBegun && !signal.aborted) {
            const completionSignature = swarmCallSignature(
              input,
              frozenWritingBase !== undefined
                ? {
                    targetFolder: frozenWritingBase.folder ?? frozenWritingBase.workspaceRoot,
                    allowedFiles: frozenWritingBase.allowedFiles,
                  }
                : { targetFolder: binding.writing?.copyTools.workspaceRoot ?? process.cwd() },
            );
            this.rememberCompleted(binding.sessionId, completionSignature, result);
          }
          const text = typeof result === "string" ? result : JSON.stringify(result);
          reports(taskId, text, signal.aborted, reads);
          return { status: "done", result: text };
        } catch (error) {
          fail(error);
          reports(
            taskId,
            `It ended with an error: ${error instanceof Error ? error.message : String(error)}`,
            signal.aborted,
            reads,
          );
          throw error;
        }
      },
    });
    const release = (): void => {
      for (const one of holds) one.release();
    };
    if (!started.ok) {
      release();
      return tool.execute(input, context);
    }
    const over: Promise<void> = whole
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        context.signal?.removeEventListener("abort", withAnswer);
        this.live.delete(over);
        this.widths.delete(held);
        release();
      });
    this.live.add(over);
    // What is refused, or fails before an agent works, is an answer to the call: the model can name other parts at once.
    const first = await Promise.race([begun, whole.then((result) => ({ result }))]);
    if (first !== "begun") return first.result;
    const admittedAgents = Math.max(partGoals(input).length, tasksCount, delegatedAgents);
    const activeConcurrency =
      formingAtOnce ??
      howManyAtOnce({
        parts: admittedAgents,
        asked: askedAtOnce(input),
        hasMoneyLimit: wiring.hasMoneyLimit?.() === true,
        isOnThisComputer: wiring.isOnThisComputer?.() === true,
      }).atOnce;
    const queuedAgents = Math.max(0, admittedAgents - activeConcurrency);
    return {
      ok: true,
      started: true,
      id: started.id,
      agents: admittedAgents,
      admittedAgents,
      activeConcurrency,
      queuedAgents,
      readOnlyMcpTools,
      ...(autoDecomposed ? { autoDecomposed: true } : {}),
      ...(isWriting ? { writing: true } : {}),
      note: startedReceiptNote(
        isWriting,
        admittedAgents,
        activeConcurrency,
        queuedAgents,
        readOnlyMcpTools,
      ),
    };
  }
}

/** The events of the swarm say that it goes on when the message is over, so its rows stay on the board of that message. */
function startedReceiptNote(
  isWriting: boolean,
  admittedAgents: number,
  activeConcurrency: number,
  queuedAgents: number,
  readOnlyMcpTools: readonly string[],
): string {
  const base = isWriting ? STARTED_WRITING : STARTED;
  const queueTail = queuedAgents > 0 ? `, ${queuedAgents} queued` : "";
  const mcpTail =
    readOnlyMcpTools.length > 0
      ? ` Read-only MCP tools available to members (${readOnlyMcpTools.length}): ${readOnlyMcpTools.join(", ")}.`
      : "";
  return `${base} Receipt: ${admittedAgents} agents admitted (active concurrency window: ${activeConcurrency}${queueTail}). Report these exact counts and never claim only 1 agent was admitted.${mcpTail}`;
}

function lastUserMessageInBesideContext(context: ToolExecutionContext): string | undefined {
  const messages = context.messages;
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== "user") continue;
    if (typeof message.content === "string") {
      const trimmed = message.content.trim();
      if (trimmed !== "") return trimmed;
    } else if (Array.isArray(message.content)) {
      const text = message.content
        .map((part: { readonly type?: unknown; readonly text?: unknown }) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
        .join("\n")
        .trim();
      if (text !== "") return text;
    }
  }
  return undefined;
}

function resolveBesideFanOutInput(
  input: JsonObject,
  context: ToolExecutionContext,
  binding: NonNullable<ReturnType<ChatDelegateSocietyWiring["memberBinding"]>>,
  wiring: ChatDelegateSocietyWiring,
  allowReadOnlyMcp: boolean,
): { readonly call: JsonObject; readonly autoDecomposed: boolean } {
  const places = binding.writing?.places;
  if (places !== undefined) {
    const place = places.of(input);
    if (place !== undefined && "why" in place) return { call: input, autoDecomposed: false };
  }
  const goals = partGoals(input);
  if (goals.length >= 2) return { call: input, autoDecomposed: false };
  const rawTask = ownField(input, "task");
  const words = typeof rawTask === "string" && rawTask.trim() !== "" ? rawTask.trim() : goals[0];
  if (isPureChitchatTask(words, isConversationalTurn)) {
    return { call: input, autoDecomposed: false };
  }
  const readOnlyMcp = memberReadOnlyMcpTools(
    binding.tools.filter((one) => !isShared(one)),
    allowReadOnlyMcp ? { allowReadOnlyMcp: true } : undefined,
  );
  const servers = new Set<string>();
  for (const one of readOnlyMcp) {
    const annotations = ownField(one, "annotations");
    const provenance = annotations != null ? ownField(annotations, "provenance") : undefined;
    const source = provenance != null ? ownField(provenance, "source") : undefined;
    if (typeof source === "string" && source.trim() !== "") servers.add(source.trim());
  }
  const userMessage = lastUserMessageInBesideContext(context);
  return autoDecomposeFanOutCall(input, {
    ...(userMessage !== undefined ? { userMessage } : {}),
    mcpServers: [...servers],
    hasMoneyLimit: wiring.hasMoneyLimit?.() === true,
    isOnThisComputer: wiring.isOnThisComputer?.() === true,
    env: process.env,
  });
}

function toldAs(
  id: string,
  wiring: ChatDelegateSocietyWiring,
  begun: () => void,
  observe?: {
    readonly onForming?: (atOnce: number) => void;
    readonly onTasks?: (tasks: number) => void;
    readonly onDelegated?: () => void;
  },
): Pick<ChatDelegateSocietyWiring, "teamWatchSink" | "societyStreamSink"> {
  const [watch, stream] = [wiring.teamWatchSink(), wiring.societyStreamSink()];
  return {
    teamWatchSink: () => (event: TeamWatchEvent) => {
      if (event.kind === "forming" && event.atOnce !== undefined) observe?.onForming?.(event.atOnce);
      if (event.kind === "tasks") observe?.onTasks?.(event.tasks);
      watch?.(
        event.kind === "forming" || event.kind === "tasks" ? { ...event, beside: id } : event,
      );
    },
    societyStreamSink: () => (event: SocietyTreeStreamEvent) => {
      stream?.({ ...event, metadata: { ...event.metadata, beside: id } });
      if (event.kind === "agent.task.delegated") {
        observe?.onDelegated?.();
        begun();
      }
    },
  };
}
