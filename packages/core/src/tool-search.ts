/**
 * Tool search / discovery (`omega-tool-search/v0`).
 *
 * Ranks an agent's available tools by relevance to a free-text query — the capability Hermes ships as
 * `tool_search` and Omega lacked. Score = per query word in the tool NAME (x2), DESCRIPTION or argument names, its
 * rarity among the tools (BM25 idf); filler words weigh little. Whole Unicode words, a word of 4+ letters also as a word's start ("git" misses "github"), case-insensitive, fail-soft.
 *
 * Provenance: the ranking logic was AUTHORED BY OMEGA'S OWN RSI LOOP — gpt-5.5/xhigh self-improved a
 * seed to pass the spec test (fitness 0.0 -> 1.0), then promoted here with types + a vitest. This is the
 * framework using recursive self-improvement to build its own missing capabilities, human-verified.
 */

import type { JsonObject, JsonValue, ToolDefinition } from "./types.js"; import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";

export const OMEGA_TOOL_SEARCH_PROTOCOL = "omega-tool-search/v0" as const;

export interface SearchableTool {
  readonly name: string;
  readonly description?: string;
  /**
   * The tool's input schema. When present, `tool_search` returns it with the match so a host that
   * withholds rarely used tools from the model can let the model discover and then call them.
   */
  readonly inputSchema?: JsonObject;
}

export interface ToolSearchResult {
  readonly name: string;
  readonly score: number;
}

export interface ToolSearchOptions {
  /** Max results. Default 10; Infinity returns all matches; <=0 returns none. */
  readonly limit?: number;
}

const DEFAULT_LIMIT = 10;
const NAME_WEIGHT = 2;
const DESC_WEIGHT = 1; const ARG_WEIGHT = 1;
const TERM_RE = (() => {
  try {
    return new RegExp("[\\p{L}\\p{N}]+", "gu");
  } catch {
    return /[A-Za-z0-9]+/g;
  }
})();

function safeString(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "";
  }
}

function readLimit(opts: ToolSearchOptions | undefined, total: number): number {
  if (opts == null) return DEFAULT_LIMIT;
  const raw = opts.limit;
  if (raw == null) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (n === Infinity) return total;
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  if (n <= 0) return 0;
  return Math.floor(n);
}

function termsFrom(query: string): string[] {
  const matches = safeString(query).toLowerCase().match(TERM_RE) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of matches) {
    if (term && !seen.has(term)) {
      seen.add(term);
      terms.push(term);
    }
  }
  return terms;
}

/**
 * Rank `tools` by relevance to `query`, returning the top `limit` as `{name, score}` sorted by score
 * descending (ties broken by original order). A query word matches a field when it is one of the field's
 * words, or, from 4 letters, the start of one ("search" matches "searching"). Each field counts a word
 * once, weighted by the word's rarity among `tools` (BM25 idf), so repeated filler words add nothing.
 * Fail-soft: returns `[]` on empty/odd input, never throws.
 */
export function searchTools(
  tools: readonly SearchableTool[],
  query: string,
  opts: ToolSearchOptions = {}
): ToolSearchResult[] {
  try {
    if (!Array.isArray(tools)) return [];
    const total = tools.length;
    const limit = readLimit(opts, total);
    if (limit <= 0 || total <= 0) return [];
    const terms = termsFrom(query);
    if (terms.length === 0) return [];
    const fields = tools.map(searchFields);
    const idf = new Map(terms.map((term) => {
      const df = fields.filter((f) => fieldHas(f.name, term) || fieldHas(f.description, term) || fieldHas(f.args, term)).length;
      return [term, Math.log(1 + (total - df + 0.5) / (df + 0.5))] as const;
    }));
    const ranked: Array<{ name: string; score: number; index: number }> = [];
    for (let i = 0; i < total; i += 1) {
      const f = fields[i]!;
      let score = 0;
      for (const term of terms) {
        const weight = (fieldHas(f.name, term) ? NAME_WEIGHT : 0) + (fieldHas(f.description, term) ? DESC_WEIGHT : 0) + (fieldHas(f.args, term) ? ARG_WEIGHT : 0);
        score += weight * (idf.get(term) ?? 0);
      }
      if (score > 0) ranked.push({ name: safeString(tools[i]?.name), score: Math.round(score * 1000) / 1000, index: i });
    }
    ranked.sort((a, b) => b.score - a.score || a.index - b.index);
    return ranked.slice(0, limit).map(({ name, score }) => ({ name, score }));
  } catch {
    return [];
  }
}

/** Input schema for the `tool_search` callable tool. */
const TOOL_SEARCH_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    query: { type: "string", description: "The capability you're looking for (free text)." },
    names: {
      type: "array",
      items: { type: "string" },
      description: "Exact tool names to load, returned before the ranked query matches."
    },
    limit: { type: "number", description: "Max results to return." }
  },
  // No field is required: `names` alone loads exact tools, and a missing query ranks nothing.
  additionalProperties: false
};

const DEFAULT_TOOL_SEARCH_DESCRIPTION =
  "Search your available tools by capability when there are many and you're unsure which to use. " +
  "Returns the most relevant tools ranked by a relevance score, with each tool's definition when known. " +
  "Use it before guessing a tool name.";

export interface ToolSearchToolOptions {
  /** Host-specific description (for example, one that explains which tools load on demand). */
  readonly description?: string;
  /** Result count when the caller passes no `limit`. Defaults to 10. */
  readonly defaultLimit?: number;
}

function exactNameMatches(tools: readonly SearchableTool[], raw: unknown): SearchableTool[] {
  if (!Array.isArray(raw)) return [];
  const wanted = new Set(raw.filter((name): name is string => typeof name === "string"));
  return tools.filter((tool) => wanted.has(tool.name));
}

function searchResultRow(tool: SearchableTool | undefined, name: string, score: number): JsonObject {
  return {
    name,
    score,
    ...(tool?.description !== undefined ? { description: tool.description } : {}),
    ...(tool?.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {})
  };
}

/**
 * Wrap {@link searchTools} as an agent-callable `tool_search` tool — the capability Hermes ships and
 * Omega's chat lacked a wrapper for. Give it the agent's available tools; the model calls it to discover
 * the right tool by capability when the tool list is large. Each match carries the tool's description
 * and input schema when the host supplied them, which is what lets a host keep rarely used tools out
 * of the model's default tool list and load them once found. `tools` is read on every call, so a
 * host may keep appending to it. Read-only, never throws.
 */
export function createToolSearchTool(
  tools: readonly SearchableTool[],
  options: ToolSearchToolOptions = {}
): ToolDefinition {
  return {
    name: "tool_search",
    description: options.description ?? DEFAULT_TOOL_SEARCH_DESCRIPTION,
    inputSchema: TOOL_SEARCH_INPUT_SCHEMA,
    annotations: withBuiltInToolIdentity("tool_search", { readOnly: true, risk: "low", title: "Tool search" }),
    execute(input: JsonObject): JsonValue {
      const query = typeof input["query"] === "string" ? (input["query"] as string) : "";
      const rawLimit = input["limit"];
      const limit = typeof rawLimit === "number" ? rawLimit : options.defaultLimit;
      // Read the index at call time: hosts append late-bound tools to `tools` after creation.
      const byName = new Map(tools.map((tool) => [tool.name, tool] as const));
      const exact = exactNameMatches(tools, input["names"]);
      const ranked = searchTools(tools, query, limit !== undefined ? { limit } : {});
      const seen = new Set(exact.map((tool) => tool.name));
      const results = [
        ...exact.map((tool) => searchResultRow(tool, tool.name, Number.MAX_SAFE_INTEGER)),
        ...ranked
          .filter((result) => !seen.has(result.name))
          .map((result) => searchResultRow(byName.get(result.name), result.name, result.score))
      ].slice(0, Math.max(exact.length, readLimit(limit !== undefined ? { limit } : undefined, tools.length)));
      return {
        ok: true,
        query,
        count: results.length,
        results
      };
    }
  };
}

/** The words of a tool's name, description and input-schema argument names (`searchTools`). */
interface SearchFields {
  readonly name: ReadonlySet<string>;
  readonly description: ReadonlySet<string>;
  readonly args: ReadonlySet<string>;
}

function wordsOf(text: string): Set<string> {
  return new Set(safeString(text).toLowerCase().match(TERM_RE) ?? []);
}

function searchFields(tool: SearchableTool | undefined): SearchFields {
  const properties = tool?.inputSchema?.["properties"];
  const args = typeof properties === "object" && properties !== null && !Array.isArray(properties) ? Object.keys(properties).join(" ") : "";
  return { name: wordsOf(safeString(tool?.name)), description: wordsOf(safeString(tool?.description)), args: wordsOf(args) };
}

/** `term` is a word of the field, or (4+ letters) the start of one. */
function fieldHas(words: ReadonlySet<string>, term: string): boolean {
  if (words.has(term)) return true;
  if (term.length < 4) return false;
  for (const word of words) if (word.startsWith(term)) return true;
  return false;
}
