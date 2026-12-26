/**
 * `wide_research` with a watcher: each thing it reads is one helper on the team board, with its tokens and its result.
 * The tool itself is core's, unchanged. Without a screen that listens it runs as it always did.
 */
import { randomUUID } from "node:crypto";
import {
  createWideResearchTool,
  OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
  textOfContent,
  type JsonObject,
  type ModelProvider,
  type SocietyTreeStreamEvent,
  type ToolDefinition,
} from "@omega/core";
import { maskCaughtErrorText } from "../environment-variable-name.js";
import {
  asHelper,
  currentHelper,
  tellResult,
  type WatchedHelper,
} from "../society/member-watch.js";
import type { ChatDelegateSocietyWiring } from "./delegate-society-wiring.js";

type Sinks = Pick<ChatDelegateSocietyWiring, "societyStreamSink" | "teamWatchSink">;

/** Of a result the event carries its beginning, as for every other helper; the whole text goes to the watcher. */
const SUMMARY_CHARS = 200;

export function createWatchedWideResearchTool(
  provider: ModelProvider,
  sinks: Sinks | undefined,
): ToolDefinition {
  const plain = createWideResearchTool({ provider });
  return {
    ...plain,
    execute: (input, context) => {
      const watched = watchedProvider(provider, thingsOf(input), sinks);
      return watched === undefined
        ? plain.execute(input, context)
        : createWideResearchTool({ provider: watched }).execute(input, context);
    },
  };
}

function thingsOf(input: unknown): readonly string[] {
  const { items } = (input ?? {}) as { readonly items?: unknown };
  return Array.isArray(items)
    ? items.filter((item): item is string => typeof item === "string")
    : [];
}

/** `provider` for one call of the tool: it makes one request for each thing, in their order. */
function watchedProvider(
  provider: ModelProvider,
  things: readonly string[],
  sinks: Sinks | undefined,
): ModelProvider | undefined {
  const tell = sinks?.societyStreamSink();
  const watch = sinks?.teamWatchSink();
  if (tell === undefined || watch === undefined || things.length === 0) return undefined;
  const runId = `wide-${randomUUID()}`;
  // A background task may read many things too, also after the message that started it has ended.
  const { lane } = currentHelper() ?? {};
  const inLane = lane === undefined ? {} : { lane };
  let sequence = 0;
  const event = (kind: SocietyTreeStreamEvent["kind"], metadata: JsonObject): void => {
    try {
      tell({
        protocol: OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
        runId,
        sequence: sequence++,
        timestamp: new Date().toISOString(),
        kind,
        nodeId: runId,
        metadata,
      });
    } catch {
      /* the screen misses it, the work goes on */
    }
  };
  let begun = 0;
  const generate: ModelProvider["generate"] = async (request) => {
    const task = things[begun] ?? "";
    begun += 1;
    if (begun === 1) {
      const at = Date.now();
      watch({ kind: "forming", at, talk: false, runId, ...inLane });
      watch({ kind: "tasks", at, runId, tasks: things.length, ...inLane });
    }
    const of: WatchedHelper = {
      teamId: runId,
      memberId: `thing-${begun}`,
      partId: `${begun}`,
      task,
    };
    const own = { memberId: of.memberId, subtaskId: of.partId ?? "", ...inLane };
    event("agent.task.delegated", { ...own, objective: task });
    try {
      const response = await asHelper(of, () => provider.generate(request), request.signal);
      const text = response.content == null ? "" : textOfContent(response.content).trim();
      tellResult(watch, of, text);
      event("agent.task.completed", {
        ...own,
        ok: text !== "",
        summary: text === "" ? "empty-artifact:" : text.slice(0, SUMMARY_CHARS),
      });
      return response;
    } catch (error) {
      const why = maskCaughtErrorText(
        error,
        error instanceof Error ? error.message : String(error),
      );
      event("agent.task.completed", { ...own, ok: false, summary: `executor-error:${why}` });
      throw error;
    }
  };
  return { id: provider.id, supports: provider.supports, generate };
}
