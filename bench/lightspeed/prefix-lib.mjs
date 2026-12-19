// Pure helpers for the prompt-prefix stability counters (bench/lightspeed/prompt-prefix.mjs).
// No workspace imports: `node --test bench/lightspeed/*.test.mjs` runs these without a build.
import { Buffer } from "node:buffer";

/** The UTF-8 byte length of `text`. */
export function utf8Length(text) {
  return Buffer.byteLength(String(text), "utf8");
}

/** The length in UTF-8 bytes of the longest common prefix of two strings, compared byte by byte. */
export function commonPrefixBytes(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/** `value` rounded to 3 decimals; 0 for anything that is not a finite number. */
export function round3(value) {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
}

/** commonBytes / laterBytes to 3 decimals; 0 when the later body is empty. */
export function prefixRatio(commonBytes, laterBytes) {
  return laterBytes > 0 ? round3(commonBytes / laterBytes) : 0;
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => (isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined);

/**
 * The provider-specific system field of a parsed request body, or undefined when the body has none.
 * - "anthropic": the top-level `system` field (a string or an array of blocks, cache markers included).
 * - "openai": the top-level `instructions` string when present, else the first `input` item whose role is
 *   `system` or `developer`.
 */
export function systemFieldOf(provider, body) {
  if (!isRecord(body)) return undefined;
  if (provider === "anthropic") return own(body, "system");
  if (provider === "openai") {
    const instructions = own(body, "instructions");
    if (typeof instructions === "string") return instructions;
    const input = own(body, "input");
    if (!Array.isArray(input)) return undefined;
    return input.find(
      (item) => own(item, "role") === "system" || own(item, "role") === "developer",
    );
  }
  throw new TypeError(`Unknown provider ${JSON.stringify(provider)}: use "anthropic" or "openai".`);
}

/** The text of content given as a string, or as an array of parts with a string `text`; markers and other fields are dropped. */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .filter((part) => typeof own(part, "text") === "string")
    .map((part) => own(part, "text"))
    .join("\n");
}

/**
 * The text of the system field only (no `cache_control` or other block fields), or undefined when the body has none.
 * It tells a change of system text apart from a change of cache markers.
 */
export function systemTextOf(provider, body) {
  const field = systemFieldOf(provider, body);
  if (field === undefined) return undefined;
  if (typeof field === "string" || Array.isArray(field)) return contentText(field);
  return contentText(own(field, "content"));
}

/** The JSON of a parsed body string, or undefined when it does not parse. */
export function parseBody(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 1 when two values serialize to the same JSON (both absent counts as the same), else 0. */
export function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null) ? 1 : 0;
}

/**
 * One entry per consecutive pair of request bodies (strings, in send order): the common prefix in bytes, the later
 * body's length in bytes, their ratio to 3 decimals, and whether the system field (systemIdentical) and its text alone
 * (systemTextIdentical) are the same in both. `parsed` is 0 when either body is not JSON; its system checks are then 0.
 */
export function comparePairs(provider, bodies) {
  const pairs = [];
  for (let index = 1; index < bodies.length; index += 1) {
    const earlier = String(bodies[index - 1]);
    const later = String(bodies[index]);
    const common = commonPrefixBytes(earlier, later);
    const laterBytes = utf8Length(later);
    const before = parseBody(earlier);
    const after = parseBody(later);
    const parsed = before !== undefined && after !== undefined;
    pairs.push({
      pair: index,
      commonPrefixBytes: common,
      laterBytes,
      prefixRatio: prefixRatio(common, laterBytes),
      parsed: parsed ? 1 : 0,
      systemIdentical: parsed
        ? sameJson(systemFieldOf(provider, before), systemFieldOf(provider, after))
        : 0,
      systemTextIdentical: parsed
        ? sameJson(systemTextOf(provider, before), systemTextOf(provider, after))
        : 0,
    });
  }
  return pairs;
}

/** Minimum and mean prefixRatio (3 decimals) and the system counts over the pairs; all 0 when there is no pair. */
export function summarizePairs(pairs) {
  if (pairs.length === 0) {
    return {
      pairs: 0,
      minPrefixRatio: 0,
      meanPrefixRatio: 0,
      minCommonPrefixBytes: 0,
      systemIdentical: 0,
      systemTextIdentical: 0,
      unparsedPairs: 0,
    };
  }
  const ratios = pairs.map((pair) => pair.prefixRatio);
  return {
    pairs: pairs.length,
    minPrefixRatio: round3(Math.min(...ratios)),
    meanPrefixRatio: round3(ratios.reduce((sum, value) => sum + value, 0) / ratios.length),
    minCommonPrefixBytes: Math.min(...pairs.map((pair) => pair.commonPrefixBytes)),
    systemIdentical: pairs.reduce((sum, pair) => sum + pair.systemIdentical, 0),
    systemTextIdentical: pairs.reduce((sum, pair) => sum + pair.systemTextIdentical, 0),
    unparsedPairs: pairs.filter((pair) => pair.parsed === 0).length,
  };
}

/** A counter key: `scenario` followed by `name` with its first letter upper-cased (`anthropicMemoryOff` + `turn1ModelCalls`). */
export function counterKey(scenario, name) {
  return `${scenario}${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** The scenario key for a provider and memory mode: `anthropicMemoryOff`, `openaiMemoryOn`. */
export function scenarioKey(provider, memory) {
  return `${provider}${memory ? "MemoryOn" : "MemoryOff"}`;
}

/** Model calls per user turn as flat counters: `[1, 2]` gives `{ turn1ModelCalls: 1, turn2ModelCalls: 2 }`. */
export function flattenTurnCalls(perTurn) {
  return Object.fromEntries(perTurn.map((calls, index) => [`turn${index + 1}ModelCalls`, calls]));
}

/** The counters of one measured scenario, keyed by `counterKey(scenario, ...)`. */
export function scenarioCounters(scenario, { perTurn, summary, otherRequests = 0 }) {
  const fields = {
    measured: 1,
    requests: perTurn.reduce((sum, calls) => sum + calls, 0),
    otherRequests,
    ...flattenTurnCalls(perTurn),
    pairs: summary.pairs,
    minPrefixRatio: summary.minPrefixRatio,
    meanPrefixRatio: summary.meanPrefixRatio,
    minCommonPrefixBytes: summary.minCommonPrefixBytes,
    systemIdentical: summary.systemIdentical,
    systemTextIdentical: summary.systemTextIdentical,
    unparsedPairs: summary.unparsedPairs,
  };
  return Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [counterKey(scenario, name), value]),
  );
}

/** The content-dependent values of a scenario: prefix ratios, prefix bytes and the system checks. */
export const CONTENT_FIELDS = [
  "minPrefixRatio",
  "meanPrefixRatio",
  "minCommonPrefixBytes",
  "systemIdentical",
  "systemTextIdentical",
];

/**
 * The values of one measured scenario split into `{ counters, info }`. With `stable` true every value is a counter.
 * With `stable` false only the structural values (measured, requests, otherRequests, turn model calls, pairs,
 * unparsedPairs) are counters, and the CONTENT_FIELDS go to `info` under the same keys, so a comparison does not gate on them.
 */
export function splitScenarioValues(scenario, result, { stable }) {
  const all = scenarioCounters(scenario, result);
  if (stable) return { counters: all, info: {} };
  const contentKeys = new Set(CONTENT_FIELDS.map((name) => counterKey(scenario, name)));
  const counters = {};
  const info = {};
  for (const [key, value] of Object.entries(all)) {
    if (contentKeys.has(key)) info[key] = value;
    else counters[key] = value;
  }
  return { counters, info };
}

/** The scenario keys whose `<scenario>Measured` counter is present and not 1, in counter order. */
export function unmeasuredScenarios(counters) {
  const suffix = "Measured";
  return Object.entries(counters ?? {})
    .filter(([key, value]) => key.endsWith(suffix) && key.length > suffix.length && value !== 1)
    .map(([key]) => key.slice(0, -suffix.length));
}

// Cache-order counters. The byte prefix above is over the body as serialized; these measures are over the order a
// provider caches in, and count bytes only (no tokens, no minimum cacheable length, no model).

/**
 * How many block boundaries before a `cache_control` block Anthropic checks for an earlier cache entry. The adapter
 * relies on the same window (models.ts withAnthropicReachBreakpoint: "about 20 blocks").
 */
export const ANTHROPIC_LOOKBACK_BLOCKS = 20;

const listOf = (value) => (Array.isArray(value) ? value : []);

/** `block` without its `cache_control` field: the marker says where to cache, it is not part of the cached bytes. */
function withoutCacheControl(block) {
  if (!isRecord(block) || !Object.hasOwn(block, "cache_control")) return block;
  return Object.fromEntries(Object.entries(block).filter(([key]) => key !== "cache_control"));
}

function hasCacheControl(block) {
  const marker = own(block, "cache_control");
  return marker !== undefined && marker !== null;
}

/** Anthropic content as blocks: a plain string is one text block, as a marked request sends it. */
function anthropicBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  return [content ?? null];
}

function segmentsOf(pieces) {
  const ends = [];
  const breakpoints = [];
  const breakpointIndexes = [];
  let offset = 0;
  for (const [index, piece] of pieces.entries()) {
    offset += utf8Length(piece.text);
    ends.push(offset);
    if (piece.marked) {
      breakpoints.push(offset);
      breakpointIndexes.push(index);
    }
  }
  return {
    text: pieces.map((piece) => piece.text).join(""),
    bytes: offset,
    ends,
    breakpoints,
    breakpointIndexes,
  };
}

/**
 * The canonical cache-order serialization of a parsed request body: `{ text, bytes, ends, breakpoints,
 * breakpointIndexes }`. `text` joins one JSON segment per block; `ends` holds the UTF-8 byte offset where each segment
 * ends, and `breakpoints` (with their segment indexes) the ends of the segments that carry `cache_control`.
 * - "anthropic": tools, then system blocks, then each message's content blocks as `[role, block]`. A string system or
 *   string content is one text block. `cache_control` is left out of every segment and kept as a breakpoint only.
 * - "openai": the `instructions` string, then tools, then input items (a string input is one segment); with
 *   `toolsFirst`, tools come before the instructions. There is no breakpoint: the Responses API caches a prefix
 *   automatically. Which of the two orders it caches in cannot be read from this repository, so both are measured.
 * Other body fields (model, tool_choice, thinking, prompt_cache_key) are not part of the text.
 */
export function cacheSegments(provider, body, { toolsFirst = false } = {}) {
  const pieces = [];
  if (provider === "anthropic") {
    for (const tool of listOf(own(body, "tools"))) {
      pieces.push({
        text: JSON.stringify(withoutCacheControl(tool)),
        marked: hasCacheControl(tool),
      });
    }
    const system = own(body, "system");
    if (system !== undefined) {
      for (const block of anthropicBlocks(system)) {
        pieces.push({
          text: JSON.stringify(withoutCacheControl(block)),
          marked: hasCacheControl(block),
        });
      }
    }
    for (const message of listOf(own(body, "messages"))) {
      const role = own(message, "role") ?? null;
      for (const block of anthropicBlocks(own(message, "content"))) {
        pieces.push({
          text: JSON.stringify([role, withoutCacheControl(block)]),
          marked: hasCacheControl(block),
        });
      }
    }
    return segmentsOf(pieces);
  }
  if (provider === "openai") {
    const instructions = own(body, "instructions");
    const instructionPieces =
      instructions === undefined ? [] : [{ text: JSON.stringify(instructions), marked: false }];
    const toolPieces = listOf(own(body, "tools")).map((tool) => ({
      text: JSON.stringify(tool),
      marked: false,
    }));
    if (toolsFirst) pieces.push(...toolPieces, ...instructionPieces);
    else pieces.push(...instructionPieces, ...toolPieces);
    const input = own(body, "input");
    const items = Array.isArray(input) ? input : input === undefined ? [] : [input];
    for (const item of items) pieces.push({ text: JSON.stringify(item), marked: false });
    return segmentsOf(pieces);
  }
  throw new TypeError(`Unknown provider ${JSON.stringify(provider)}: use "anthropic" or "openai".`);
}

/**
 * Anthropic, the same-breakpoint measure: the largest offset that is a breakpoint of both `prev` and `next` and up to
 * which `next`'s canonical text is byte-identical to `prev`'s; 0 when either has no breakpoint. Both are
 * cacheSegments() results. It sees no entry behind a breakpoint that moved, so it stops at the system block whenever
 * the last-message marker moves to a new turn. It is not the decision measure: cacheLookbackBytes is.
 */
export function cacheReusableBytes(prev, next) {
  if (prev.breakpoints.length === 0 || next.breakpoints.length === 0) return 0;
  const common = commonPrefixBytes(prev.text, next.text);
  let best = 0;
  for (const offset of next.breakpoints) {
    if (offset <= common && offset > best && prev.breakpoints.includes(offset)) best = offset;
  }
  return best;
}

/**
 * Anthropic, with the cache entries `prev` wrote: the largest breakpoint offset of `prev` up to which `next`'s
 * canonical text is byte-identical to `prev`'s, that is a block boundary in `next`, and that has a breakpoint of
 * `next` at most `lookback` blocks after it (a read checks earlier boundaries from each breakpoint). 0 when either
 * side has no breakpoint.
 */
export function cacheLookbackBytes(prev, next, lookback = ANTHROPIC_LOOKBACK_BLOCKS) {
  if (prev.breakpoints.length === 0 || next.breakpoints.length === 0) return 0;
  const common = commonPrefixBytes(prev.text, next.text);
  let best = 0;
  for (const offset of prev.breakpoints) {
    if (offset > common || offset <= best) continue;
    const index = next.ends.indexOf(offset);
    if (index === -1) continue;
    if (next.breakpointIndexes.some((marked) => marked >= index && marked - index <= lookback))
      best = offset;
  }
  return best;
}

/** OpenAI: the longest common prefix, in UTF-8 bytes, of two canonical serializations (cacheSegments results). */
export function cachePrefixBytes(prev, next) {
  return commonPrefixBytes(prev.text, next.text);
}

/**
 * The largest segment end of `next` (a cacheSegments result) at or below `common`: a common prefix cut back to whole
 * blocks, so a match that stops inside a block (the instructions string, say) counts none of that block. 0 when the
 * first segment already differs.
 */
export function alignedPrefixBytes(next, common) {
  let best = 0;
  for (const end of next.ends) {
    if (end > common) break;
    best = end;
  }
  return best;
}

const EMPTY_CACHE_PAIR = {
  parsed: 0,
  earlierMarked: 0,
  canonicalBytes: 0,
  cacheReusableBytes: 0,
  cacheReusableRatio: 0,
  cacheLookbackBytes: 0,
  cacheLookbackRatio: 0,
  cacheDecisionBytes: 0,
  cacheDecisionRatio: 0,
  cacheDecisionToolsFirstBytes: 0,
  cacheDecisionToolsFirstRatio: 0,
};

function cachePairValues(canonicalBytes, earlierMarked, bytes) {
  return {
    parsed: 1,
    earlierMarked: earlierMarked ? 1 : 0,
    canonicalBytes,
    cacheReusableBytes: bytes.reusable,
    cacheReusableRatio: prefixRatio(bytes.reusable, canonicalBytes),
    cacheLookbackBytes: bytes.lookback,
    cacheLookbackRatio: prefixRatio(bytes.lookback, canonicalBytes),
    cacheDecisionBytes: bytes.decision,
    cacheDecisionRatio: prefixRatio(bytes.decision, canonicalBytes),
    cacheDecisionToolsFirstBytes: bytes.decisionToolsFirst,
    cacheDecisionToolsFirstRatio: prefixRatio(bytes.decisionToolsFirst, canonicalBytes),
  };
}

function anthropicCachePair(before, after) {
  const prev = cacheSegments("anthropic", before);
  const next = cacheSegments("anthropic", after);
  const lookback = cacheLookbackBytes(prev, next);
  return cachePairValues(next.bytes, prev.breakpoints.length > 0, {
    reusable: cacheReusableBytes(prev, next),
    lookback,
    decision: lookback,
    decisionToolsFirst: lookback,
  });
}

function openaiCachePair(before, after) {
  const prev = cacheSegments("openai", before);
  const next = cacheSegments("openai", after);
  const common = cachePrefixBytes(prev, next);
  const prevToolsFirst = cacheSegments("openai", before, { toolsFirst: true });
  const nextToolsFirst = cacheSegments("openai", after, { toolsFirst: true });
  const commonToolsFirst = cachePrefixBytes(prevToolsFirst, nextToolsFirst);
  return cachePairValues(next.bytes, true, {
    reusable: common,
    lookback: common,
    decision: alignedPrefixBytes(next, common),
    decisionToolsFirst: alignedPrefixBytes(nextToolsFirst, commonToolsFirst),
  });
}

/**
 * One entry per consecutive pair of request bodies (strings, in send order), over the canonical cache order:
 * `canonicalBytes` (the later body's) and, each with its ratio to canonicalBytes:
 * - `cacheReusableBytes`: Anthropic cacheReusableBytes; OpenAI the byte prefix (cachePrefixBytes), an upper bound.
 * - `cacheLookbackBytes`: Anthropic cacheLookbackBytes; OpenAI the byte prefix again.
 * - `cacheDecisionBytes`, the decision measure: Anthropic cacheLookbackBytes; OpenAI the byte prefix cut back to whole
 *   blocks (alignedPrefixBytes), instructions first.
 * - `cacheDecisionToolsFirstBytes`: OpenAI the same with tools before the instructions; Anthropic, whose order is
 *   documented, the decision measure again.
 * `earlierMarked` is 1 when the earlier request carries a cache_control block (Anthropic; always 1 on OpenAI): an
 * unmarked request writes no cache entry, so the decision summary leaves that pair out. `parsed` is 0, and every value
 * 0, when either body is not JSON.
 */
export function compareCachePairs(provider, bodies) {
  if (provider !== "anthropic" && provider !== "openai")
    throw new TypeError(
      `Unknown provider ${JSON.stringify(provider)}: use "anthropic" or "openai".`,
    );
  const measurePair = provider === "anthropic" ? anthropicCachePair : openaiCachePair;
  const pairs = [];
  for (let index = 1; index < bodies.length; index += 1) {
    const before = parseBody(String(bodies[index - 1]));
    const after = parseBody(String(bodies[index]));
    if (before === undefined || after === undefined) {
      pairs.push({ pair: index, ...EMPTY_CACHE_PAIR });
      continue;
    }
    pairs.push({ pair: index, ...measurePair(before, after) });
  }
  return pairs;
}

function meanOf(values) {
  return values.length === 0
    ? 0
    : round3(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function minOf(values) {
  return values.length === 0 ? 0 : round3(Math.min(...values));
}

/**
 * One arm's summary from its compareCachePairs() and comparePairs() results over the same bodies: pair counts, the
 * system check count, mean and min of each cache ratio, and the mean raw prefix ratio. The decision ratios are over
 * the `decisionPairs` only (parsed, and the earlier request marked); every other value is over all pairs. All 0 when
 * there is no pair.
 */
export function summarizeCachePairs(cachePairs, rawPairs = []) {
  const reusable = cachePairs.map((pair) => pair.cacheReusableRatio);
  const lookback = cachePairs.map((pair) => pair.cacheLookbackRatio);
  const decided = cachePairs.filter((pair) => pair.parsed === 1 && pair.earlierMarked === 1);
  const decision = decided.map((pair) => pair.cacheDecisionRatio);
  const toolsFirst = decided.map((pair) => pair.cacheDecisionToolsFirstRatio);
  return {
    pairs: cachePairs.length,
    unparsedPairs: cachePairs.filter((pair) => pair.parsed === 0).length,
    decisionPairs: decided.length,
    systemIdentical: rawPairs.reduce((sum, pair) => sum + pair.systemIdentical, 0),
    meanCacheDecisionRatio: meanOf(decision),
    minCacheDecisionRatio: minOf(decision),
    meanCacheDecisionToolsFirstRatio: meanOf(toolsFirst),
    minCacheDecisionToolsFirstRatio: minOf(toolsFirst),
    meanCacheReusableRatio: meanOf(reusable),
    minCacheReusableRatio: minOf(reusable),
    meanCacheLookbackRatio: meanOf(lookback),
    minCacheLookbackRatio: minOf(lookback),
    meanPrefixRatio: meanOf(rawPairs.map((pair) => pair.prefixRatio)),
  };
}

/** The key of one recall arm within a scenario: `anthropicMemoryOn` + `recall-before-input-kept` gives `anthropicMemoryOnArmRecallBeforeInputKept`. */
export function armScenarioKey(scenario, arm) {
  const pascal = String(arm)
    .split("-")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join("");
  return `${scenario}Arm${pascal}`;
}

/** The content-dependent values of an arm: the system check and the cache and prefix ratios. */
export const ARM_CONTENT_FIELDS = [
  "systemIdentical",
  "meanCacheDecisionRatio",
  "minCacheDecisionRatio",
  "meanCacheDecisionToolsFirstRatio",
  "minCacheDecisionToolsFirstRatio",
  "meanCacheReusableRatio",
  "minCacheReusableRatio",
  "meanCacheLookbackRatio",
  "minCacheLookbackRatio",
  "meanPrefixRatio",
];

/**
 * The values of one measured arm split into `{ counters, info }`, keyed by `counterKey(armKey, ...)`. The structural
 * values (measured, requests, pairs, unparsedPairs, decisionPairs) are always counters; the ARM_CONTENT_FIELDS are
 * counters only when `stable` is true, else info.
 */
export function splitArmValues(armKey, { requests, summary }, { stable }) {
  const keyed = (values) =>
    Object.fromEntries(
      Object.entries(values).map(([name, value]) => [counterKey(armKey, name), value]),
    );
  const structural = {
    measured: 1,
    requests,
    pairs: summary.pairs,
    unparsedPairs: summary.unparsedPairs,
    decisionPairs: summary.decisionPairs,
  };
  const content = Object.fromEntries(ARM_CONTENT_FIELDS.map((name) => [name, summary[name]]));
  if (stable) return { counters: keyed({ ...structural, ...content }), info: {} };
  return { counters: keyed(structural), info: keyed(content) };
}

/** The margin of the recall-placement decision rule (README "Decision rule"), in thousandths of a ratio. */
export const VERDICT_MARGIN_THOUSANDTHS = 50;

const thousandths = (value) => Math.round(Number(value) * 1000);

function ruleMet(summary, reference, meanField, minField) {
  const margin = VERDICT_MARGIN_THOUSANDTHS;
  const mean = thousandths(summary[meanField]) >= thousandths(reference[meanField]) - margin;
  const min = thousandths(summary[minField]) >= thousandths(reference[minField]) - margin;
  return mean && min;
}

function ruleDetail(summary, reference, meanField, minField) {
  return `mean ${summary[meanField]} vs ${reference[meanField]}, min ${summary[minField]} vs ${reference[minField]}`;
}

/**
 * The recall-placement decision rule (README "Decision rule") for one memory-on arm, as a string. `summary` is the
 * arm's summarizeCachePairs() result and `reference` the same provider's memory-off main summary from the same run.
 * The rule is met when the arm's mean decision ratio is at least the reference mean minus 0.05 and its minimum at
 * least the reference minimum minus 0.05, compared in thousandths. On OpenAI it must hold in both assumed orders
 * (instructions first, tools first); one of the two is "undecided". It is "undecided" too when the pack was found in
 * fewer requests than every request after turn 1 (`recallFound` below `recallExpected`), when a cut did not leave the
 * expected static text (`staticMismatch`), or when a request's system text was not the runtime's rendered system
 * message (`systemUnrendered`); "n/a" without a reference. A byte rule only: it says nothing about a provider's cache.
 */
export function armVerdict({
  provider,
  summary,
  reference,
  recallFound,
  recallExpected,
  staticMismatch = 0,
  systemUnrendered = 0,
}) {
  if (reference === undefined || reference.decisionPairs === 0)
    return "n/a: no memory-off main reference";
  if (summary.decisionPairs === 0) return "undecided: no pair to compare";
  if (recallFound < recallExpected)
    return `undecided: the pack was found in ${recallFound} requests, expected at least ${recallExpected} (every request after turn 1)`;
  if (staticMismatch > 0)
    return `undecided: ${staticMismatch} request(s) where the pack's cut did not leave the expected static text`;
  if (systemUnrendered > 0)
    return `undecided: ${systemUnrendered} request(s) whose system text is not the rendered system message`;
  const fields = ["meanCacheDecisionRatio", "minCacheDecisionRatio"];
  const met = ruleMet(summary, reference, ...fields);
  const detail = ruleDetail(summary, reference, ...fields);
  if (provider !== "openai") return `${met ? "rule met" : "rule not met"} (${detail})`;
  const toolsFields = ["meanCacheDecisionToolsFirstRatio", "minCacheDecisionToolsFirstRatio"];
  const toolsFirst = ruleMet(summary, reference, ...toolsFields);
  const toolsDetail = ruleDetail(summary, reference, ...toolsFields);
  if (met === toolsFirst)
    return `${met ? "rule met" : "rule not met"} in both orders (instructions first: ${detail}; tools first: ${toolsDetail})`;
  const word = (value) => (value ? "met" : "not met");
  return `undecided: rule ${word(met)} with instructions first (${detail}) and ${word(toolsFirst)} with tools first (${toolsDetail})`;
}
