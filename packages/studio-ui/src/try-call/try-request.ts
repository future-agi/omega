// Try this call (STUDIO-10X §6.13), the words and the request: one concern, pure. A recorded model call opens with its
// prompt as the content lane kept it and with what the turn ran it with (the server's starting point: the recorded
// model, and the temperature and tools of the setting the turn ran with, else the agent's own); the person may change
// the model, the temperature, the system message (the agent's instructions), user input, earlier plain-text context,
// and which tools are offered. What is sent says only what changed, so the server's "changed" list and ours agree.
// A setting is what the agent runs with (model, temperature, instructions, tools); conversation edits are trial-only
// input, never a setting, so they never go into one. Nothing here is applied to the agent: putting the settings in a
// setting, or rerunning from the step with them, is the person's choice (useTrySettings.ts), and that setting keeps the
// rest of the setting the turn ran with (`studioTriedSettingConfig`).

import type {
  StudioCallTryMessage, StudioCallTryRequest, StudioCallTryResult, StudioCallTryStart, StudioModelCall, StudioPresetAgentOverride
} from "@omega/studio-protocol/client";
import { toolCallText } from "../story/call-meta.js";
import { plural, seconds, usd } from "../story/run-line.js";

/** What the person can change, as the fields hold it. */
export interface TryEdits {
  readonly model: string;
  /** The field's text, as the turn ran it to start with; "" only when the turn set none. */
  readonly temperature: string;
  readonly system: string;
  readonly user: string;
  /** Sparse, trial-only context edits, indexed by position in the recorded prompt. */
  readonly earlier?: Readonly<Partial<Record<number, string>>>;
  /** The tools offered, or undefined when Studio does not know the agent's tools (the ones the turn offered are). */
  readonly tools: readonly string[] | undefined;
}

/** The recorded call as a try starts from it. */
export interface TryOrigin {
  readonly model: string;
  readonly messages: readonly StudioCallTryMessage[];
  /** Incomplete recorded text cannot be edited as if it were the whole message. */
  readonly truncatedAt: readonly number[];
  /** Where the system message and the last user message are in `messages` (-1: none). */
  readonly systemAt: number;
  readonly userAt: number;
  /** The tools the agent may be offered (its own), when Studio knows them. */
  readonly tools: readonly string[] | undefined;
  /** The tools the turn offered it (its setting's, else its own), when Studio knows them. */
  readonly offered: readonly string[] | undefined;
  /** The temperature the turn ran it at; null: none was set. */
  readonly temperature: number | null;
}

/** What the turn ran the call with, as the server says it (`GET .../try`); undefined when it is not known. */
export type TryRanWith = Pick<StudioCallTryStart, "temperature" | "tools" | "allowedTools">;

const ROLES: ReadonlySet<string> = new Set(["system", "user", "assistant", "tool"]);

/**
 * When an open try starts again: another call, or another starting point. The call and its starting point are read
 * again as the page moves (the trace re-read, a reconnect, the settings catalog after a write), each time as a new
 * object; reading the same values again keeps the person's fields and answers, so the key is the values, not the object.
 */
export function tryOriginKey(callId: string, ran: TryRanWith | undefined): string {
  return JSON.stringify([callId, ran?.temperature ?? null, ran?.tools ?? null, ran?.allowedTools ?? null]);
}

/** The try's starting point from a recorded call (its kept prompt; Studio's own notes are not messages) and what the turn ran it with. */
export function tryOrigin(call: StudioModelCall, ran: TryRanWith | undefined): TryOrigin {
  const prompt = (call.content?.prompt ?? []).filter((message) => ROLES.has(message.role));
  const messages: StudioCallTryMessage[] = prompt.map((message) => ({
    role: message.role as StudioCallTryMessage["role"], content: message.content,
    ...(!Object.hasOwn(message, "toolCallId") || message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(!Object.hasOwn(message, "toolCalls") || message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls })
  }));
  const truncatedAt = prompt.flatMap((message, at) => Object.hasOwn(message, "truncated") && message.truncated === true ? [at] : []);
  const systemAt = messages.findIndex((message) => message.role === "system");
  const userAt = messages.map((message) => message.role).lastIndexOf("user");
  return { model: call.model, messages, truncatedAt, systemAt, userAt, tools: ran?.allowedTools, offered: ran?.tools, temperature: ran?.temperature ?? null };
}

/** The fields as the try opens: everything as the turn ran it. */
export function startingEdits(origin: TryOrigin): TryEdits {
  return {
    model: origin.model, temperature: origin.temperature === null ? "" : String(origin.temperature), system: origin.messages[origin.systemAt]?.content ?? "",
    user: origin.messages[origin.userAt]?.content ?? "", tools: origin.offered ?? origin.tools
  };
}

/**
 * A temperature field's value: a number from 0 to 2, or a problem in words. Empty is none only when the turn set none: a
 * setting cannot say "no temperature", so a try that drops one could never be kept or rerun as it ran.
 */
export function temperatureOf(text: string, ran: number | null = null): { readonly value: number | undefined } | { readonly problem: string } {
  if (text.trim() === "") return ran === null ? { value: undefined } : { problem: `Temperature is a number from 0 to 2 (the turn ran at ${ran}).` };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > 2) {
    return { problem: ran === null ? "Temperature is a number from 0 to 2, or empty for none." : `Temperature is a number from 0 to 2 (the turn ran at ${ran}).` };
  }
  return { value };
}

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());

/** Effective earlier text, or undefined when the message must stay read-only. Shared by the editor and request. */
export function earlierText(origin: TryOrigin, edits: TryEdits, index: number): string | undefined {
  const message = Object.hasOwn(origin.messages, index) ? origin.messages[index] : undefined;
  if (message === undefined || index === origin.systemAt || index === origin.userAt
    || !Object.hasOwn(message, "role") || (message.role !== "user" && message.role !== "assistant")
    || !Object.hasOwn(message, "content") || typeof message.content !== "string"
    || (Object.hasOwn(message, "toolCallId") && message.toolCallId !== undefined)
    || (Object.hasOwn(message, "toolCalls") && message.toolCalls !== undefined)
    || (Object.hasOwn(origin, "truncatedAt") && origin.truncatedAt.includes(index))) return undefined;
  // The content lane projects non-text parts as markers, not editable plain text. Be conservative about literal markers too.
  if (/\[(?:image|file|audio|video|event|custom)\]/.test(message.content)) return undefined;
  const earlier = Object.hasOwn(edits, "earlier") ? edits.earlier : undefined;
  const text = earlier !== undefined && Object.hasOwn(earlier, index) ? earlier[index] : undefined;
  return typeof text === "string" ? text : message.content;
}

/** Whether Studio cut this recorded message for length (own-field read), so it cannot stand for the whole message. */
export const isCut = (origin: TryOrigin, index: number): boolean =>
  index >= 0 && Object.hasOwn(origin, "truncatedAt") && origin.truncatedAt.includes(index);

/** Plain words for a cut message, shown where it would be edited. */
export const cutWords = "Cut: longer than Studio keeps, so it can't be edited or saved here.";

/** What changed against what the turn ran the call with, by field. */
export function changedFields(origin: TryOrigin, edits: TryEdits): { readonly settings: readonly string[]; readonly message: boolean } {
  const start = startingEdits(origin);
  const temperature = temperatureOf(edits.temperature, origin.temperature);
  const settings = [
    edits.model.trim() !== start.model ? "model" : undefined,
    "value" in temperature && temperature.value !== undefined && temperature.value !== origin.temperature ? "temperature" : undefined,
    edits.system !== start.system && !isCut(origin, origin.systemAt) ? "instructions" : undefined,
    origin.tools !== undefined && !sameList(edits.tools, start.tools) ? "tools" : undefined
  ].filter((field): field is string => field !== undefined);
  const contextChanged = origin.messages.some((message, at) => {
    const text = earlierText(origin, edits, at);
    return text !== undefined && Object.hasOwn(message, "content") && text !== message.content;
  });
  return { settings, message: (edits.user !== start.user && !isCut(origin, origin.userAt)) || contextChanged };
}

/** The request a try sends: only what changed. A problem in words when a field cannot be sent. */
export function tryRequest(origin: TryOrigin, edits: TryEdits): { readonly request: StudioCallTryRequest } | { readonly problem: string } {
  const model = edits.model.trim();
  if (model === "" || /\s/.test(model)) return { problem: "Name a model with no spaces, such as openrouter:google/gemini-3.5-flash." };
  const temperature = temperatureOf(edits.temperature, origin.temperature);
  if ("problem" in temperature) return temperature;
  if (edits.tools !== undefined && origin.tools !== undefined && edits.tools.some((tool) => !origin.tools!.includes(tool))) {
    return { problem: "Offer only the agent's own tools." };
  }
  const start = startingEdits(origin);
  const asked = changedFields(origin, edits);
  const sendsMessages = asked.message || edits.system !== start.system || edits.user !== start.user;
  const cutNames = [
    isCut(origin, origin.systemAt) && sendsMessages ? "the instructions" : undefined,
    isCut(origin, origin.userAt) && sendsMessages ? "what the user said" : undefined,
    sendsMessages && origin.messages.some((_, at) => at !== origin.systemAt && at !== origin.userAt && isCut(origin, at)) ? "an earlier message" : undefined
  ].filter((name): name is string => name !== undefined);
  if (cutNames.length > 0) return { problem: `Studio cut ${cutNames.join(" and ")} for length, so this try can't send the prompt. Change only the model or temperature, or undo your edits to the messages.` };
  const changed = changedFields(origin, edits);
  const messages = origin.messages.map((message, index) => {
    const text = earlierText(origin, edits, index);
    return index === origin.systemAt ? { ...message, content: edits.system }
      : index === origin.userAt ? { ...message, content: edits.user }
      : text === undefined ? message : { ...message, content: text };
  });
  return {
    request: {
      ...(changed.settings.includes("model") ? { model } : {}),
      ...(changed.settings.includes("temperature") ? { temperature: temperature.value! } : {}),
      ...(changed.settings.includes("instructions") || changed.message ? { messages } : {}),
      ...(changed.settings.includes("tools") && edits.tools !== undefined ? { tools: [...edits.tools] } : {})
    }
  };
}

/**
 * The settings a try changed, as one agent node's part of a setting (model, instructions, temperature, tools). The
 * setting written from them keeps the rest of the setting the turn ran with (`studioTriedSettingConfig`).
 */
export function settingsOf(origin: TryOrigin, edits: TryEdits): StudioPresetAgentOverride {
  const changed = changedFields(origin, edits).settings;
  const temperature = temperatureOf(edits.temperature, origin.temperature);
  return {
    ...(changed.includes("model") ? { model: edits.model.trim() } : {}),
    ...(changed.includes("instructions") ? { instructions: edits.system } : {}),
    ...(changed.includes("temperature") && "value" in temperature && temperature.value !== undefined ? { temperature: temperature.value } : {}),
    ...(changed.includes("tools") && edits.tools !== undefined ? { tools: [...edits.tools] } : {})
  };
}

/** What the setting written from a try starts from, in words: "As written" or "Alt writer" v2 (and whether it was rebuilt). */
export function basisWords(setting: StudioCallTryStart["setting"]): string {
  if (setting.preset === null) return "what this turn ran with (As written)";
  const named = `the setting this turn ran with, "${setting.preset.name}" v${setting.preset.version}`;
  return setting.rebuilt ? `${named} (that version is gone, so its agent settings as the turn recorded them)` : named;
}

/** The setting's name: "Draft reply as tried" (at most 120 characters). */
export function settingName(stepName: string): string {
  const name = `${stepName} as tried`;
  return name.length <= 120 ? name : `${name.slice(0, 119)}…`;
}

/** One answer's line: "1.9 s · 175 in · 35 out tokens · $0.0007" (or "not priced"). */
export function resultLine(result: Pick<StudioCallTryResult, "durationMs" | "usage" | "costUsd" | "model">): string {
  const tokens = result.usage === null ? "no token counts reported"
    : [result.usage.inputTokens === null ? undefined : `${result.usage.inputTokens} in`, result.usage.outputTokens === null ? undefined : `${result.usage.outputTokens} out`]
      .filter((part) => part !== undefined).join(" · ") + " tokens";
  return [seconds(result.durationMs), tokens, result.costUsd === null ? "not priced" : usd(result.costUsd)].join(" · ");
}

/** A tool call the tried reply asks for, said and never run: `would call issue_refund(order_id: "A-1001") · not run`. */
export function plannedWords(call: StudioCallTryResult["plannedToolCalls"][number]): string {
  return `would call ${toolCallText({ toolName: call.name, arguments: call.arguments }).full} · not run`;
}

/** What changed, in words, for a try's column ("model, instructions"; "as recorded"). */
export function changedWords(changed: readonly string[]): string {
  if (changed.length === 0) return "as recorded";
  return changed.map((item) => (item === "messages" ? "prompt" : item)).join(", ");
}

/** "Call 2 of 3" when a step made more than one model call. */
export function callPlace(index: number, count: number): string | undefined {
  return count > 1 ? `Call ${index + 1} of ${count}` : undefined;
}

/** Earlier context is trial-only, never part of reusable agent settings. */
export function earlierWords(count: number): string {
  return `${plural(count, "other message")} · text edits are trial-only, not saved in reusable settings. Tool-bearing and unsupported content stays read-only.`;
}
