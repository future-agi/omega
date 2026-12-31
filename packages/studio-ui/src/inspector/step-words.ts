// What the step view says about one step (STUDIO-10X §6.6, ruling 2026-10-21: "a plain-words step view in the left
// column: what it did, why, what it used; never the raw runtime record"): one concern, pure. Where the step is ("Turn
// 1 · v1 · step 3 of 5"), what it was told and given (an agent's instructions and its message, read from its first
// model call; a tool's arguments; anything else's input), and what it used (the model, its calls and tokens, the tools
// it called and how each went). Ids, trace ids and runtime fields are never words here: they are in Show raw events.

import type { StudioModelCall, StudioNodeCall, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { answerShape, answerText } from "../render/answer-shape.js";
import { modelWord } from "../graph/node-words.js";
import { askCallTimeoutMs, askOutcomeWords } from "../calls/ask-words.js";
import { approvalWords, TOOL_STATUS_WORDS } from "../calls/call-words.js";
import { cutArguments } from "../story/call-meta.js";

/** Where a step is among its turn's steps, numbered as the map numbers them (graph/map-moment.ts nodeStepPlace). */
export interface StepPlace {
  readonly step: number;
  readonly count: number;
}

/**
 * "Turn 1 · v1 · step 2 of 4": the story's words for the turn, then the step's place, in the same words and numbers
 * that head the map ("Showing the map at step 2 of 4") and the calls ("Step 2 came from ..."): §6.6, critique M9.
 */
export function stepWhere(turn: string | undefined, place: StepPlace | undefined): string | undefined {
  return [turn, place === undefined ? undefined : `step ${place.step} of ${place.count}`].filter((part) => part !== undefined).join(" · ") || undefined;
}

const modelCalls = (calls: readonly StudioNodeCall[]) => calls.filter((row) => row.kind === "model").map((row) => row.call as StudioModelCall);
const toolCalls = (calls: readonly StudioNodeCall[]) => calls.filter((row) => row.kind === "tool").map((row) => row.call as StudioNodeToolCall);

/** What an agent step was told: its first model call's system prompt (undefined when it had none or none was kept). */
export function toldText(calls: readonly StudioNodeCall[]): string | undefined {
  const prompt = modelCalls(calls)[0]?.content?.prompt;
  const system = prompt?.filter((message) => message.role === "system").map((message) => message.content).join("\n\n").trim();
  return system === undefined || system === "" ? undefined : system;
}

/** What an agent step was given: its first model call's own messages (the person's or the workflow's), as text. */
export function givenByCall(calls: readonly StudioNodeCall[]): string | undefined {
  const prompt = modelCalls(calls)[0]?.content?.prompt;
  const said = prompt?.filter((message) => message.role === "user").map((message) => message.content).join("\n\n").trim();
  return said === undefined || said === "" ? undefined : said;
}

/** A step's input as words (a tool's arguments, a step's input record), by the answer rules; runtime fields left out. */
export function inputWords(input: unknown): string | undefined {
  const text = answerText(answerShape(input)).trim();
  return text === "" ? undefined : text;
}

/** What a tool's step called its tool with, from its own call: the input of the step's record is what the step before it returned. */
export function calledWith(calls: readonly StudioNodeCall[]): string | undefined {
  const call = toolCalls(calls).find((item) => item.source === "node");
  if (call === undefined || call.arguments === null) return undefined;
  return cutArguments(call.arguments) ?? inputWords(call.arguments) ?? "No arguments.";
}

export interface UsedWords {
  /** "gemini-3.5-flash · 2 model calls · 384 tokens". */
  readonly model: string | undefined;
  /** One line per tool it called, with who let it run when it asked first: "issue_refund · Done · Approved by the tests". */
  readonly tools: readonly string[];
}

/** What an agent step used, from its calls: the model, how many calls and tokens, and each tool call with how it went. */
export function usedWords(calls: readonly StudioNodeCall[], declaredModel: string | undefined): UsedWords {
  const models = modelCalls(calls);
  const names = [...new Set(models.map((call) => modelWord(call.model)))];
  const tokens = models.reduce<number | undefined>((sum, call) => {
    const total = call.usage?.totalTokens ?? (call.usage?.inputTokens != null && call.usage.outputTokens != null ? call.usage.inputTokens + call.usage.outputTokens : null);
    return total === null || total === undefined ? sum : (sum ?? 0) + total;
  }, undefined);
  const parts = [
    names.length > 0 ? names.join(", ") : declaredModel === undefined ? undefined : modelWord(declaredModel),
    models.length === 0 ? undefined : `${models.length} model ${models.length === 1 ? "call" : "calls"}`,
    tokens === undefined ? undefined : `${tokens} tokens`
  ].filter((part): part is string => part !== undefined);
  return {
    model: parts.length === 0 ? undefined : parts.join(" · "),
    tools: toolCalls(calls).map((call) =>
      [call.toolName, call.ask === undefined ? TOOL_STATUS_WORDS[call.status] : askOutcomeWords(call.ask, askCallTimeoutMs(call), call.toolName), ...(call.approval === undefined ? [] : [approvalWords(call.approval)])].join(" · "))
  };
}

/** The first `lines` lines of a text, and whether more follow (the view's Show all; calm rule 15 keeps the rest one click away). */
export function firstLines(text: string, lines = 6): { readonly head: string; readonly more: boolean } {
  const all = text.split("\n");
  return { head: all.slice(0, lines).join("\n"), more: all.length > lines };
}
