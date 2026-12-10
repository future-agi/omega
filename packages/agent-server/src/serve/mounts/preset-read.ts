// What a caller without `assistants:read` receives where a Studio answer carries a preset: ids and names only. The decision is
// `servePresetReadable` alone (the context's `presetReadable`); this file only reshapes an answer around it.

import type { IncomingMessage } from "node:http";
import { findOperation, STUDIO_DEFAULT_MAX_BODY_BYTES } from "@omega/studio-protocol";
import type { ServeMountContext } from "./types.js";

type Json = Record<string, unknown>;

/** The fields a caller without preset read access receives. */
export function reducedPreset(preset: Json): Json {
  return { id: preset.id, entryId: preset.entryId, name: preset.name };
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The Studio operations whose answers carry presets, by what they carry. */
const PRESET_BODIES = new Set(["createPreset", "updatePreset", "activatePresetVersion", "createPresetVersion"]);
const PRESET_LISTS = new Set(["listPresets", "searchPresets"]);

/** Every Studio operation whose answer is reduced here (the census test checks it against the protocol's operations). */
export const PRESET_REDUCED_OPERATIONS: readonly string[] = [...PRESET_BODIES, ...PRESET_LISTS, "setDefaultPreset", "getChat"];
const REDUCED = new Set(PRESET_REDUCED_OPERATIONS);
/** The LangGraph routes whose answer the mount builds from a preset and reduces through the same decision. */
export const PRESET_REDUCED_WIRE_ROUTES: readonly string[] = ["POST /assistants/search", "POST /assistants", "POST /assistants/{assistant_id}/latest", "PATCH /assistants/{assistant_id}"];
/** The MCP methods whose answer is built from presets and reduced through the same decision. */
export const PRESET_REDUCED_MCP_METHODS: readonly string[] = ["tools/list"];

/** The most a buffered answer may hold: the Studio route body limit. */
export const PRESET_REPLY_MAX_BYTES = STUDIO_DEFAULT_MAX_BODY_BYTES;
/** The one answer for a buffered reply that is too large, cannot be read or cannot be JSON-parsed: the same on every route. */
export const PRESET_REPLY_UNAVAILABLE = Object.freeze({ status: 502, code: "preset_reply_unavailable", message: "The preset reply could not be checked." });

/** Whether this request is one whose Studio answer must pass the preset read decision. */
export function presetReplyOperation(method: string, pathname: string): string | undefined {
  const operationId = findOperation(method.toLowerCase(), pathname)?.operationId;
  return operationId !== undefined && REDUCED.has(operationId) ? operationId : undefined;
}

/** `value` with every preset it carries reduced or omitted for a caller `readable` refuses. */
export async function reducePresetReply(operationId: string, value: unknown, readable: (presetId: string) => Promise<boolean>): Promise<unknown> {
  if (!isObject(value)) return value;
  const allowed = async (id: unknown) => typeof id === "string" && await readable(id);
  if (PRESET_BODIES.has(operationId)) return await allowed(value.id) ? value : reducedPreset(value);
  if (PRESET_LISTS.has(operationId)) {
    if (!Array.isArray(value.presets)) return value;
    const presets: unknown[] = [];
    for (const item of value.presets) presets.push(!isObject(item) || await allowed(item.id) ? item : reducedPreset(item));
    return { ...value, presets };
  }
  if (operationId === "setDefaultPreset") return value.presetId === null || await allowed(value.presetId) ? value : { ...value, version: null };
  // getChat: a reply's `preset` is omitted, never reduced, for a caller who cannot read that preset.
  if (Array.isArray(value.transcript)) {
    const transcript: unknown[] = [];
    for (const message of value.transcript) {
      if (isObject(message) && isObject(message.preset) && !await allowed(message.preset.id)) { const { preset: _omitted, ...rest } = message; transcript.push(rest); } else transcript.push(message);
    }
    return { ...value, transcript };
  }
  return value;
}

/** Reads a whole upstream answer, at most `PRESET_REPLY_MAX_BYTES`: undefined when it is longer or fails. */
function bodyOf(answer: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise(resolve => {
    const parts: Buffer[] = [];
    let size = 0, over = false;
    answer.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > PRESET_REPLY_MAX_BYTES) { over = true; parts.length = 0; answer.destroy(); resolve(undefined); return; }
      parts.push(chunk);
    });
    answer.once("end", () => resolve(over ? undefined : Buffer.concat(parts)));
    answer.once("error", () => resolve(undefined));
    answer.once("close", () => resolve(over ? undefined : Buffer.concat(parts)));
  });
}

function sendUnavailable(context: ServeMountContext): void {
  context.sendError(PRESET_REPLY_UNAVAILABLE.status, PRESET_REPLY_UNAVAILABLE.code, PRESET_REPLY_UNAVAILABLE.message, context.cors);
}

/**
 * Answers the caller with Studio's answer after the read decision: a 2xx JSON body passes `reducePresetReply`; any other answer is
 * sent as it came. An answer over `PRESET_REPLY_MAX_BYTES`, one that cannot be read or one that is not JSON is `PRESET_REPLY_UNAVAILABLE`: one fixed error, never Studio's body.
 */
export async function answerWithPresetRead(context: ServeMountContext, operationId: string, answer: IncomingMessage, readable: (presetId: string) => Promise<boolean>): Promise<void> {
  const status = answer.statusCode ?? 502;
  const raw = await bodyOf(answer);
  if (raw === undefined) { sendUnavailable(context); return; }
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value === undefined || ["connection", "keep-alive", "transfer-encoding", "content-length", "etag", "content-encoding"].includes(name)) continue;
    headers[name] = value;
  }
  Object.assign(headers, context.cors);
  let out = raw;
  if (status >= 200 && status < 300) {
    let value: unknown;
    try { value = JSON.parse(raw.toString("utf8")); } catch { sendUnavailable(context); return; }
    out = Buffer.from(JSON.stringify(await reducePresetReply(operationId, value, readable)), "utf8");
  }
  headers["content-length"] = String(out.length);
  context.res.writeHead(status, headers);
  context.res.end(out);
}
