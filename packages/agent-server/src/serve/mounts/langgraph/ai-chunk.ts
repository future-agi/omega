// The `messages` stream's message accumulation, as langgraph-api does it for a chunk stream: the chunks of one message id are
// added with langchain-core's `+` (content, additional_kwargs, response_metadata, tool_call_chunks merged by index, usage added)
// and each `messages/partial` carries the sum so far with the `tool_calls` and `invalid_tool_calls` parsed from its
// tool_call_chunks. The pieces come from the bridge child, whose own projection and Studio's redaction lane have already limited
// what a piece holds; this module reads only the fields named below (an explicit allowlist) and never copies a message whole.

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: Json, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

/** The tool_call_chunk fields a client receives. */
const CHUNK_KEYS = ["name", "args", "id", "index", "type"] as const;
/** The usage_metadata number fields and their nested detail objects. */
const MAX_PARSE_LENGTH = 65_536;

/** What a message accumulates while its id streams. */
export interface ChunkState {
  content: string | unknown[];
  additionalKwargs: Json;
  responseMetadata: Json;
  toolCallChunks: Json[];
  usage: Json | null;
  id: string;
  name: unknown;
  hasName: boolean;
  chunkPosition: unknown;
  hasChunkPosition: boolean;
}

export function newChunkState(id: string): ChunkState {
  return { content: "", additionalKwargs: {}, responseMetadata: {}, toolCallChunks: [], usage: null, id, name: null, hasName: false, chunkPosition: null, hasChunkPosition: false };
}

/** langchain-core `merge_dicts`: strings join, numbers add (index, created and timestamp take the newer), dicts and lists merge, null yields. */
function mergeDicts(left: Json, right: Json): Json {
  const merged: Json = { ...left };
  for (const [key, value] of Object.entries(right)) {
    const current = Object.hasOwn(merged, key) ? merged[key] : undefined;
    if (!Object.hasOwn(merged, key) || (value !== null && current === null)) merged[key] = value;
    else if (value === null) continue;
    else if (typeof current !== typeof value || Array.isArray(current) !== Array.isArray(value)) merged[key] = value;
    else if (typeof current === "string") {
      if ((key === "index" && current.startsWith("lc_")) || (["id", "output_version", "model_provider"].includes(key) && current === value)) continue;
      merged[key] = current + (value as string);
    } else if (Array.isArray(current)) merged[key] = mergeLists(current, value as unknown[]);
    else if (isObject(current) && isObject(value)) merged[key] = mergeDicts(current, value);
    else if (current === value) continue;
    else if (typeof current === "number") merged[key] = ["index", "created", "timestamp"].includes(key) ? value : current + (value as number);
    else merged[key] = value;
  }
  return merged;
}

/** langchain-core `merge_lists`: an item with an index merges into the one with the same index and a consistent id. */
function mergeLists(left: unknown[], right: unknown[]): unknown[] {
  const merged = [...left];
  for (const item of right) {
    const indexed = isObject(item) && Object.hasOwn(item, "index") && (typeof item.index === "number" || (typeof item.index === "string" && item.index.startsWith("lc_")));
    const target = !indexed ? -1 : merged.findIndex((entry) => {
      if (!isObject(entry) || !Object.hasOwn(entry, "index") || entry.index !== (item as Json).index) return false;
      const a = own(entry, "id"), b = own(item as Json, "id");
      return a === undefined || a === null || a === "" || b === undefined || b === null || b === "" || a === b;
    });
    if (target < 0) { merged.push(item); continue; }
    const { type: _type, ...rest } = item as Json;
    merged[target] = mergeDicts(merged[target] as Json, "type" in (item as Json) ? rest : item as Json);
  }
  return merged;
}

/** langchain-core `merge_content` for the two shapes a bridge piece has: its text, or a list of blocks. */
function mergeContent(left: string | unknown[], right: string | unknown[]): string | unknown[] {
  if (typeof left === "string") return typeof right === "string" ? left + right : (left === "" ? [...right] : [left, ...right]);
  if (Array.isArray(right)) return mergeLists(left, right);
  if (right === "") return left;
  const last = left.at(-1);
  return typeof last === "string" ? [...left.slice(0, -1), last + right] : [...left, right];
}

/** langchain-core `add_usage`: numbers add, and the nested detail objects add key by key. */
function addUsage(left: Json | null, right: Json): Json {
  if (left === null) return right;
  const out: Json = { ...left };
  for (const [key, value] of Object.entries(right)) {
    const current = own(out, key);
    out[key] = isObject(value) ? addUsage(isObject(current) ? current : null, value) : typeof value === "number" ? (typeof current === "number" ? current : 0) + value : value;
  }
  return out;
}

const tidyChunk = (value: unknown): Json | undefined => isObject(value) ? Object.fromEntries(CHUNK_KEYS.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])) : undefined;
const tidyObject = (value: unknown): Json => isObject(value) ? value : {};

/** One more chunk of the message. `text` is the piece's lane-redacted text (the content of a plain-text chunk). */
export function addChunk(state: ChunkState, message: Json, text: string): void {
  const content = own(message, "content");
  state.content = mergeContent(state.content, Array.isArray(content) ? content : text);
  state.additionalKwargs = mergeDicts(state.additionalKwargs, tidyObject(own(message, "additional_kwargs")));
  state.responseMetadata = mergeDicts(state.responseMetadata, tidyObject(own(message, "response_metadata")));
  const chunks = own(message, "tool_call_chunks");
  if (Array.isArray(chunks)) state.toolCallChunks = mergeLists(state.toolCallChunks, chunks.map(tidyChunk).filter((chunk): chunk is Json => chunk !== undefined)) as Json[];
  const usage = own(message, "usage_metadata");
  if (isObject(usage)) state.usage = addUsage(state.usage, usage);
  if (Object.hasOwn(message, "name")) { state.hasName = true; if (state.name === null || state.name === undefined) state.name = own(message, "name") ?? null; }
  if (Object.hasOwn(message, "chunk_position")) { state.hasChunkPosition = true; if (own(message, "chunk_position") === "last") state.chunkPosition = "last"; }
}

/** langchain-core `parse_partial_json`: closes what is open, then drops trailing characters until the text parses; undefined when nothing does. */
export function parsePartialJson(source: string): unknown {
  try { return JSON.parse(source); } catch { /* fall through to the partial parse */ }
  if (source.length > MAX_PARSE_LENGTH) return undefined;
  const chars: string[] = [];
  const stack: string[] = [];
  let inString = false, escaped = false;
  for (const ch of source) {
    let next = ch;
    if (inString) {
      if (ch === "\"" && !escaped) inString = false;
      else if (ch === "\n" && !escaped) next = "\\n";
      else if (ch === "\\") escaped = !escaped;
      else escaped = false;
    } else if (ch === "\"") { inString = true; escaped = false; }
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.length > 0 && stack.at(-1) === ch) stack.pop();
      else return undefined;
    }
    chars.push(next);
  }
  if (inString) { if (escaped) chars.pop(); chars.push("\""); }
  const closers = stack.reverse().join("");
  while (chars.length > 0) {
    try { return JSON.parse(chars.join("") + closers); } catch { chars.pop(); }
  }
  return undefined;
}

/** The `tool_calls` and `invalid_tool_calls` of a message's tool_call_chunks, as `AIMessageChunk` derives them. */
export function parseToolCalls(chunks: readonly Json[]): { readonly toolCalls: Json[]; readonly invalid: Json[] } {
  const toolCalls: Json[] = [], invalid: Json[] = [];
  const bad = (chunk: Json) => invalid.push({ name: own(chunk, "name") ?? null, args: own(chunk, "args") ?? null, id: own(chunk, "id") ?? null, error: null, type: "invalid_tool_call" });
  for (const chunk of chunks) {
    const args = own(chunk, "args");
    const parsed = typeof args === "string" && args !== "" ? parsePartialJson(args) : {};
    if (isObject(parsed)) toolCalls.push({ name: typeof own(chunk, "name") === "string" ? own(chunk, "name") : "", args: parsed, id: own(chunk, "id") ?? null, type: "tool_call" });
    else bad(chunk);
  }
  return { toolCalls, invalid };
}

/** The `messages/partial` message: LangGraph's AIMessageChunk fields for the sum so far. */
export function partialOf(state: ChunkState): Json {
  const { toolCalls, invalid } = parseToolCalls(state.toolCallChunks);
  return {
    content: state.content, additional_kwargs: state.additionalKwargs, response_metadata: state.responseMetadata, type: "AIMessageChunk",
    ...(state.hasName ? { name: state.name } : {}), id: state.id, tool_calls: toolCalls, invalid_tool_calls: invalid,
    usage_metadata: state.usage, tool_call_chunks: state.toolCallChunks, ...(state.hasChunkPosition ? { chunk_position: state.chunkPosition } : {})
  };
}

/** The fields of a whole message (`messages/complete`) a client receives; `tool_call_chunks` and `chunk_position` belong to chunks only. */
const COMPLETE_KEYS = ["additional_kwargs", "response_metadata", "name", "tool_calls", "invalid_tool_calls", "usage_metadata", "tool_call_id", "artifact", "status"] as const;

/** A whole bridge message as LangGraph's `messages/complete` message: an allowlist of its fields, the accepted text as its content. */
export function completeOf(message: Json, id: string, type: string, content: string | unknown[]): Json {
  const out: Json = { content, type, id };
  for (const key of COMPLETE_KEYS) if (Object.hasOwn(message, key)) out[key] = message[key];
  if (!isObject(out.additional_kwargs)) out.additional_kwargs = {};
  if (!isObject(out.response_metadata)) out.response_metadata = {};
  return out;
}
