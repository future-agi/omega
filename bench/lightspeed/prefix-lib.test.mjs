// Small tests for the prompt-prefix helpers. Run: node --test "bench/lightspeed/*.test.mjs"
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commonPrefixBytes,
  comparePairs,
  counterKey,
  flattenTurnCalls,
  prefixRatio,
  CONTENT_FIELDS,
  scenarioCounters,
  scenarioKey,
  splitScenarioValues,
  summarizePairs,
  systemFieldOf,
  systemTextOf,
  unmeasuredScenarios,
  utf8Length,
  ARM_CONTENT_FIELDS,
  alignedPrefixBytes,
  armScenarioKey,
  armVerdict,
  cacheLookbackBytes,
  cacheReusableBytes,
  cacheSegments,
  compareCachePairs,
  round3,
  splitArmValues,
  summarizeCachePairs,
} from "./prefix-lib.mjs";

test("commonPrefixBytes counts the shared leading bytes", () => {
  assert.equal(commonPrefixBytes("abcdef", "abcxyz"), 3);
  assert.equal(commonPrefixBytes("abc", "abc"), 3);
  assert.equal(commonPrefixBytes("abc", "abcdef"), 3);
  assert.equal(commonPrefixBytes("", "abc"), 0);
  assert.equal(commonPrefixBytes("xbc", "abc"), 0);
});

test("commonPrefixBytes and utf8Length count UTF-8 bytes, not UTF-16 units", () => {
  // U+00E9 is 2 bytes and U+20AC is 3 bytes in UTF-8.
  assert.equal(utf8Length("\u00e9"), 2);
  assert.equal(utf8Length("a\u20ac"), 4);
  assert.equal(commonPrefixBytes("caf\u00e9!", "caf\u00e9?"), 5);
  // U+00E9 (C3 A9) and U+00E8 (C3 A8) share their first byte.
  assert.equal(commonPrefixBytes("\u00e9", "\u00e8"), 1);
});

test("prefixRatio has 3 decimals and is 0 for an empty later body", () => {
  assert.equal(prefixRatio(1, 3), 0.333);
  assert.equal(prefixRatio(2, 3), 0.667);
  assert.equal(prefixRatio(5, 5), 1);
  assert.equal(prefixRatio(0, 0), 0);
});

test("systemFieldOf reads Anthropic system and OpenAI instructions or the first system/developer item", () => {
  const anthropic = {
    model: "m",
    messages: [],
    system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
  };
  assert.deepEqual(systemFieldOf("anthropic", anthropic), anthropic.system);
  assert.equal(systemFieldOf("anthropic", { model: "m", messages: [] }), undefined);
  assert.equal(
    systemFieldOf("openai", { model: "m", instructions: "Be brief.", input: [] }),
    "Be brief.",
  );
  const developer = { role: "developer", content: "Be brief." };
  assert.deepEqual(
    systemFieldOf("openai", { model: "m", input: [{ role: "user", content: "hi" }, developer] }),
    developer,
  );
  assert.equal(
    systemFieldOf("openai", { model: "m", input: [{ role: "user", content: "hi" }] }),
    undefined,
  );
  assert.throws(() => systemFieldOf("other", {}), TypeError);
});

test("systemTextOf drops cache markers so only the text is compared", () => {
  const marked = {
    system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral", ttl: "1h" } }],
  };
  const plain = { system: [{ type: "text", text: "Be brief." }] };
  assert.equal(systemTextOf("anthropic", marked), "Be brief.");
  assert.equal(systemTextOf("anthropic", plain), "Be brief.");
  assert.equal(systemTextOf("openai", { instructions: "Be brief.", input: [] }), "Be brief.");
  assert.equal(
    systemTextOf("openai", {
      input: [{ role: "system", content: [{ type: "input_text", text: "Be brief." }] }],
    }),
    "Be brief.",
  );
});

test("comparePairs compares each body with the one before it", () => {
  const first = JSON.stringify({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    system: [{ type: "text", text: "S" }],
  });
  const second = JSON.stringify({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "next" },
    ],
    system: [{ type: "text", text: "S", cache_control: { type: "ephemeral" } }],
  });
  const third = JSON.stringify({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "next" },
    ],
    system: [{ type: "text", text: "S2", cache_control: { type: "ephemeral" } }],
  });
  const pairs = comparePairs("anthropic", [first, second, third]);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].pair, 1);
  assert.equal(pairs[0].commonPrefixBytes, commonPrefixBytes(first, second));
  assert.equal(pairs[0].laterBytes, utf8Length(second));
  assert.equal(pairs[0].prefixRatio, prefixRatio(pairs[0].commonPrefixBytes, pairs[0].laterBytes));
  assert.equal(pairs[0].systemIdentical, 0, "a cache marker changes the system field");
  assert.equal(pairs[0].systemTextIdentical, 1, "but not its text");
  assert.equal(pairs[1].systemIdentical, 0);
  assert.equal(pairs[1].systemTextIdentical, 0);
  assert.equal(pairs[1].parsed, 1);
});

test("comparePairs marks a body that is not JSON as unparsed", () => {
  const pairs = comparePairs("openai", ['{"instructions":"a"}', "not json"]);
  assert.equal(pairs[0].parsed, 0);
  assert.equal(pairs[0].systemIdentical, 0);
  assert.equal(pairs[0].commonPrefixBytes, 0);
});

test("comparePairs gives no pair for fewer than two bodies", () => {
  assert.deepEqual(comparePairs("anthropic", []), []);
  assert.deepEqual(comparePairs("anthropic", ["{}"]), []);
});

test("summarizePairs gives min, mean and counts, and zeros without NaN for no pair", () => {
  const summary = summarizePairs([
    {
      pair: 1,
      commonPrefixBytes: 10,
      laterBytes: 20,
      prefixRatio: 0.5,
      parsed: 1,
      systemIdentical: 1,
      systemTextIdentical: 1,
    },
    {
      pair: 2,
      commonPrefixBytes: 30,
      laterBytes: 40,
      prefixRatio: 0.75,
      parsed: 1,
      systemIdentical: 0,
      systemTextIdentical: 1,
    },
    {
      pair: 3,
      commonPrefixBytes: 1,
      laterBytes: 3,
      prefixRatio: 0.333,
      parsed: 0,
      systemIdentical: 0,
      systemTextIdentical: 0,
    },
  ]);
  assert.deepEqual(summary, {
    pairs: 3,
    minPrefixRatio: 0.333,
    meanPrefixRatio: 0.528,
    minCommonPrefixBytes: 1,
    systemIdentical: 1,
    systemTextIdentical: 2,
    unparsedPairs: 1,
  });
  const empty = summarizePairs([]);
  assert.equal(empty.pairs, 0);
  for (const value of Object.values(empty)) assert.ok(Number.isFinite(value));
});

test("counter keys flatten per scenario and per turn", () => {
  assert.equal(scenarioKey("anthropic", false), "anthropicMemoryOff");
  assert.equal(scenarioKey("openai", true), "openaiMemoryOn");
  assert.equal(
    counterKey("anthropicMemoryOff", "turn1ModelCalls"),
    "anthropicMemoryOffTurn1ModelCalls",
  );
  assert.deepEqual(flattenTurnCalls([1, 2, 1]), {
    turn1ModelCalls: 1,
    turn2ModelCalls: 2,
    turn3ModelCalls: 1,
  });
  const counters = scenarioCounters("openaiMemoryOn", {
    perTurn: [1, 2],
    otherRequests: 0,
    summary: summarizePairs(
      comparePairs("openai", [
        '{"instructions":"a","input":[]}',
        '{"instructions":"a","input":[1]}',
        '{"instructions":"a","input":[1,2]}',
      ]),
    ),
  });
  assert.equal(counters.openaiMemoryOnMeasured, 1);
  assert.equal(counters.openaiMemoryOnRequests, 3);
  assert.equal(counters.openaiMemoryOnTurn1ModelCalls, 1);
  assert.equal(counters.openaiMemoryOnTurn2ModelCalls, 2);
  assert.equal(counters.openaiMemoryOnPairs, 2);
  assert.equal(counters.openaiMemoryOnSystemIdentical, 2);
  for (const value of Object.values(counters)) assert.equal(typeof value, "number");
});

test("splitScenarioValues keeps every value a counter when stable, and moves content values to info when not", () => {
  const result = {
    perTurn: [1, 1, 1],
    otherRequests: 0,
    summary: summarizePairs(
      comparePairs("openai", [
        '{"instructions":"a","input":[]}',
        '{"instructions":"a","input":[1]}',
        '{"instructions":"b","input":[1,2]}',
      ]),
    ),
  };
  const all = scenarioCounters("openaiMemoryOn", result);
  const stable = splitScenarioValues("openaiMemoryOn", result, { stable: true });
  assert.deepEqual(stable.counters, all);
  assert.deepEqual(stable.info, {});
  const moving = splitScenarioValues("openaiMemoryOn", result, { stable: false });
  assert.deepEqual(Object.keys(moving.counters).sort(), [
    "openaiMemoryOnMeasured",
    "openaiMemoryOnOtherRequests",
    "openaiMemoryOnPairs",
    "openaiMemoryOnRequests",
    "openaiMemoryOnTurn1ModelCalls",
    "openaiMemoryOnTurn2ModelCalls",
    "openaiMemoryOnTurn3ModelCalls",
    "openaiMemoryOnUnparsedPairs",
  ]);
  assert.deepEqual(
    Object.keys(moving.info).sort(),
    CONTENT_FIELDS.map((name) => counterKey("openaiMemoryOn", name)).sort(),
  );
  for (const [key, value] of Object.entries(moving.info)) assert.equal(value, all[key]);
  assert.equal(moving.info.openaiMemoryOnSystemIdentical, 1);
  assert.equal(
    Object.keys(moving.counters).length + Object.keys(moving.info).length,
    Object.keys(all).length,
  );
});

test("unmeasuredScenarios lists each scenario whose Measured counter is not 1", () => {
  assert.deepEqual(
    unmeasuredScenarios({
      turns: 6,
      anthropicMemoryOffMeasured: 1,
      anthropicMemoryOffPairs: 5,
      openaiMemoryOnMeasured: 1,
    }),
    [],
  );
  assert.deepEqual(
    unmeasuredScenarios({
      turns: 6,
      anthropicMemoryOffMeasured: 0,
      anthropicMemoryOnMeasured: 1,
      openaiMemoryOffMeasured: 1,
      openaiMemoryOnMeasured: 0,
    }),
    ["anthropicMemoryOff", "openaiMemoryOn"],
  );
  assert.deepEqual(unmeasuredScenarios({ Measured: 0 }), [], "a bare suffix names no scenario");
  assert.deepEqual(unmeasuredScenarios({}), []);
  assert.deepEqual(unmeasuredScenarios(undefined), []);
});

const MARK = { type: "ephemeral", ttl: "1h" };
const TOOL = { name: "t", description: "d", input_schema: { type: "object" } };

function textBlock(text, marked) {
  return marked ? { type: "text", text, cache_control: MARK } : { type: "text", text };
}

/**
 * An Anthropic body as a marked request sends it: cache_control on the tool, the system block and the last message
 * block (none with `marked` false). `turns` alternate user and assistant, starting with the user.
 */
function anthropicRequest(system, turns, marked = true) {
  return {
    model: "m",
    max_tokens: 10,
    messages: turns.map((text, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [textBlock(text, marked && index === turns.length - 1)],
    })),
    system: [textBlock(system, marked)],
    tools: [marked ? { ...TOOL, cache_control: MARK } : TOOL],
  };
}

test("cacheSegments serializes Anthropic tools, system, then message blocks, with cache_control as offsets only", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    system: [{ type: "text", text: "S", cache_control: MARK }],
    tools: [{ name: "t", input_schema: { type: "object" }, cache_control: MARK }],
  };
  const tool = '{"name":"t","input_schema":{"type":"object"}}';
  const system = '{"type":"text","text":"S"}';
  const message = '["user",{"type":"text","text":"hi"}]';
  const segments = cacheSegments("anthropic", body);
  assert.equal(segments.text, `${tool}${system}${message}`);
  const toolEnd = utf8Length(tool);
  const systemEnd = toolEnd + utf8Length(system);
  assert.deepEqual(segments.ends, [toolEnd, systemEnd, systemEnd + utf8Length(message)]);
  assert.deepEqual(segments.breakpoints, [toolEnd, systemEnd]);
  assert.deepEqual(segments.breakpointIndexes, [0, 1]);
  assert.equal(segments.bytes, utf8Length(segments.text));
  // A string system is one text block, as a block array with the same text.
  const plain = cacheSegments("anthropic", { ...body, system: "S" });
  assert.equal(plain.text, segments.text);
  assert.deepEqual(plain.breakpoints, [toolEnd]);
});

test("Anthropic cache reuse: an identical request reuses all of it", () => {
  const body = anthropicRequest("S", ["hi", "ok", "next"]);
  const prev = cacheSegments("anthropic", body);
  const next = cacheSegments("anthropic", structuredClone(body));
  assert.equal(cacheReusableBytes(prev, next), next.bytes);
  assert.equal(cacheLookbackBytes(prev, next), next.bytes);
  const [pair] = compareCachePairs("anthropic", [JSON.stringify(body), JSON.stringify(body)]);
  assert.equal(pair.parsed, 1);
  assert.equal(pair.canonicalBytes, next.bytes);
  assert.equal(pair.cacheReusableRatio, 1);
  assert.equal(pair.cacheLookbackRatio, 1);
});

test("Anthropic cache reuse: a change in the last message only stops at the system breakpoint", () => {
  const prev = cacheSegments("anthropic", anthropicRequest("S", ["hi", "ok", "next"]));
  const next = cacheSegments("anthropic", anthropicRequest("S", ["hi", "ok", "other"]));
  assert.equal(next.breakpoints.length, 3);
  assert.equal(cacheReusableBytes(prev, next), next.breakpoints[1]);
  assert.equal(cacheLookbackBytes(prev, next), next.breakpoints[1]);
});

test("Anthropic cache reuse: a change in system stops at the tools breakpoint", () => {
  const prev = cacheSegments("anthropic", anthropicRequest("S1", ["hi", "ok", "next"]));
  const next = cacheSegments("anthropic", anthropicRequest("S2", ["hi", "ok", "next"]));
  assert.equal(next.breakpoints[0], next.ends[0]);
  assert.equal(cacheReusableBytes(prev, next), next.breakpoints[0]);
  assert.equal(cacheLookbackBytes(prev, next), next.breakpoints[0]);
});

test("Anthropic cache reuse: without cache_control nothing is reusable, even for identical requests", () => {
  const body = anthropicRequest("S", ["hi", "ok", "next"], false);
  const prev = cacheSegments("anthropic", body);
  const next = cacheSegments("anthropic", body);
  assert.deepEqual(next.breakpoints, []);
  assert.equal(cacheReusableBytes(prev, next), 0);
  assert.equal(cacheLookbackBytes(prev, next), 0);
  // A marked request after an unmarked one: the earlier one wrote no entry, so neither measure credits reuse.
  const marked = cacheSegments("anthropic", anthropicRequest("S", ["hi", "ok", "next"]));
  assert.equal(cacheReusableBytes(prev, marked), 0);
  assert.equal(cacheLookbackBytes(prev, marked), 0);
  const [pair] = compareCachePairs("anthropic", [
    JSON.stringify(anthropicRequest("S", ["hi", "ok", "next"], false)),
    JSON.stringify(anthropicRequest("S", ["hi", "ok", "next"])),
  ]);
  assert.equal(pair.earlierMarked, 0);
  assert.equal(pair.cacheReusableBytes, 0);
  assert.equal(pair.cacheDecisionBytes, 0);
});

test("Anthropic cache reuse: a new turn reads the earlier last-message entry only through the lookback", () => {
  const prev = cacheSegments("anthropic", anthropicRequest("S", ["hi"]));
  const next = cacheSegments("anthropic", anthropicRequest("S", ["hi", "ok", "next"]));
  assert.ok(prev.bytes > next.breakpoints[1]);
  assert.equal(cacheReusableBytes(prev, next), next.breakpoints[1], "no breakpoint of next");
  assert.equal(cacheLookbackBytes(prev, next), prev.bytes);
  assert.equal(cacheLookbackBytes(prev, next, 1), next.breakpoints[1], "outside the window");
});

test("OpenAI cache reuse: instructions, tools, then input items, and the longest identical prefix", () => {
  const tool = { type: "function", name: "t", parameters: { type: "object" } };
  const user = { role: "user", content: "hi" };
  const first = { model: "m", instructions: "Be brief.", input: [user], tools: [tool] };
  const segments = cacheSegments("openai", first);
  assert.equal(
    segments.text,
    `${JSON.stringify("Be brief.")}${JSON.stringify(tool)}${JSON.stringify(user)}`,
  );
  assert.deepEqual(segments.breakpoints, []);
  const later = [user, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
  const second = { ...first, input: later };
  const changed = { ...second, instructions: "Be short." };
  const bodies = [first, second, changed].map((body) => JSON.stringify(body));
  const pairs = compareCachePairs("openai", bodies);
  assert.equal(pairs[0].cacheReusableBytes, segments.bytes);
  assert.equal(pairs[0].cacheLookbackBytes, segments.bytes);
  assert.equal(pairs[0].canonicalBytes, cacheSegments("openai", second).bytes);
  assert.equal(pairs[1].cacheReusableBytes, utf8Length('"Be '));
  assert.equal(pairs[1].cacheLookbackBytes, pairs[1].cacheReusableBytes);
  // The decision measure counts whole blocks only, in both assumed orders.
  assert.equal(pairs[0].earlierMarked, 1);
  assert.equal(pairs[0].cacheDecisionBytes, segments.bytes);
  assert.equal(pairs[0].cacheDecisionToolsFirstBytes, segments.bytes);
  assert.equal(pairs[1].cacheDecisionBytes, 0, "the instructions differ inside their block");
  assert.equal(pairs[1].cacheDecisionToolsFirstBytes, utf8Length(JSON.stringify(tool)));
  const toolsFirst = cacheSegments("openai", first, { toolsFirst: true });
  assert.equal(
    toolsFirst.text,
    `${JSON.stringify(tool)}${JSON.stringify("Be brief.")}${JSON.stringify(user)}`,
  );
  assert.equal(toolsFirst.bytes, segments.bytes);
});

test("alignedPrefixBytes cuts a common prefix back to the last whole segment", () => {
  const next = { ends: [3, 7, 10] };
  assert.equal(alignedPrefixBytes(next, 2), 0);
  assert.equal(alignedPrefixBytes(next, 3), 3);
  assert.equal(alignedPrefixBytes(next, 6), 3);
  assert.equal(alignedPrefixBytes(next, 7), 7);
  assert.equal(alignedPrefixBytes(next, 100), 10);
  assert.equal(alignedPrefixBytes({ ends: [] }, 5), 0);
});

test("compareCachePairs marks a body that is not JSON and refuses an unknown provider", () => {
  const [pair] = compareCachePairs("anthropic", ["{}", "not json"]);
  assert.equal(pair.parsed, 0);
  assert.equal(pair.cacheReusableRatio, 0);
  assert.equal(pair.cacheLookbackRatio, 0);
  assert.deepEqual(compareCachePairs("openai", ["{}"]), []);
  assert.throws(() => compareCachePairs("other", []), TypeError);
  assert.throws(() => cacheSegments("other", {}), TypeError);
});

test("summarizeCachePairs gives means, minimums and the system count, and zeros for no pair", () => {
  const requests = [
    anthropicRequest("S", ["hi"]),
    anthropicRequest("S", ["hi", "ok", "next"]),
    anthropicRequest("S2", ["hi", "ok", "next", "ok", "last"]),
  ];
  const bodies = requests.map((body) => JSON.stringify(body));
  const cachePairs = compareCachePairs("anthropic", bodies);
  const rawPairs = comparePairs("anthropic", bodies);
  const summary = summarizeCachePairs(cachePairs, rawPairs);
  const [first, second] = cachePairs;
  assert.equal(summary.pairs, 2);
  assert.equal(summary.unparsedPairs, 0);
  assert.equal(summary.systemIdentical, 1);
  const lookback = round3((first.cacheLookbackRatio + second.cacheLookbackRatio) / 2);
  assert.equal(summary.meanCacheLookbackRatio, lookback);
  const reusable = round3((first.cacheReusableRatio + second.cacheReusableRatio) / 2);
  assert.equal(summary.meanCacheReusableRatio, reusable);
  assert.equal(summary.minCacheLookbackRatio, second.cacheLookbackRatio);
  assert.ok(first.cacheLookbackRatio > second.cacheLookbackRatio, "a system change cuts reuse");
  const prefix = round3((rawPairs[0].prefixRatio + rawPairs[1].prefixRatio) / 2);
  assert.equal(summary.meanPrefixRatio, prefix);
  assert.equal(summary.decisionPairs, 2);
  assert.equal(summary.meanCacheDecisionRatio, summary.meanCacheLookbackRatio);
  const empty = summarizeCachePairs([]);
  assert.equal(empty.pairs, 0);
  for (const value of Object.values(empty)) assert.equal(value, 0);
});

test("summarizeCachePairs leaves a pair whose earlier request is unmarked out of the decision values", () => {
  const requests = [
    anthropicRequest("S", ["hi"], false),
    anthropicRequest("S", ["hi", "ok", "next"]),
    anthropicRequest("S", ["hi", "ok", "next", "ok", "last"]),
  ];
  const cachePairs = compareCachePairs("anthropic", requests.map((body) => JSON.stringify(body)));
  assert.deepEqual(cachePairs.map((pair) => pair.earlierMarked), [0, 1]);
  assert.ok(cachePairs[1].cacheDecisionRatio > 0);
  const summary = summarizeCachePairs(cachePairs);
  assert.equal(summary.pairs, 2);
  assert.equal(summary.decisionPairs, 1);
  assert.equal(summary.meanCacheDecisionRatio, cachePairs[1].cacheDecisionRatio);
  assert.equal(summary.minCacheDecisionRatio, cachePairs[1].cacheDecisionRatio);
  assert.equal(summary.minCacheLookbackRatio, 0, "the lookback values still cover every pair");
});

test("armVerdict applies the decision rule against the memory-off main reference", () => {
  const values = (mean, min, toolsMean = mean, toolsMin = min) => ({
    decisionPairs: 5,
    meanCacheDecisionRatio: mean,
    minCacheDecisionRatio: min,
    meanCacheDecisionToolsFirstRatio: toolsMean,
    minCacheDecisionToolsFirstRatio: toolsMin,
  });
  const reference = values(0.9, 0.8);
  const base = { provider: "anthropic", reference, recallFound: 5, recallExpected: 5 };
  const verdict = (summary, extra = {}) => armVerdict({ ...base, summary, ...extra });
  const same = values(0.9, 0.8);
  assert.match(verdict(values(0.85, 0.75)), /^rule met \(/, "exactly at the 0.05 margin");
  assert.match(verdict(values(0.849, 0.75)), /^rule not met \(/);
  assert.match(verdict(values(0.95, 0.749)), /^rule not met \(/);
  assert.match(verdict(same, { reference: undefined }), /^n\/a: /);
  const empty = { ...reference, decisionPairs: 0 };
  assert.match(verdict(same, { reference: empty }), /^n\/a: /);
  assert.match(verdict({ ...same, decisionPairs: 0 }), /^undecided: no pair/);
  assert.match(verdict(same, { recallFound: 4 }), /^undecided: the pack was found in 4 /);
  assert.match(verdict(same, { staticMismatch: 1 }), /^undecided: 1 request/);
  assert.match(verdict(same, { systemUnrendered: 2 }), /^undecided: 2 request/);
  const openai = (summary) => verdict(summary, { provider: "openai" });
  assert.match(openai(same), /^rule met in both orders/);
  assert.match(openai(values(0.1, 0.1)), /^rule not met in both orders/);
  assert.match(openai(values(0.9, 0.8, 0.1, 0.1)), /^undecided: rule met with instructions/);
  assert.match(openai(values(0.1, 0.1, 0.9, 0.8)), /^undecided: rule not met with instructions/);
});

test("armScenarioKey and splitArmValues keep content values out of counters unless stable", () => {
  assert.equal(
    armScenarioKey("anthropicMemoryOn", "recall-before-input-kept"),
    "anthropicMemoryOnArmRecallBeforeInputKept",
  );
  assert.equal(armScenarioKey("openaiMemoryOff", "main"), "openaiMemoryOffArmMain");
  const key = "openaiMemoryOnArmMain";
  const summary = summarizeCachePairs([]);
  const moving = splitArmValues(key, { requests: 6, summary }, { stable: false });
  assert.deepEqual(Object.keys(moving.counters).sort(), [
    "openaiMemoryOnArmMainDecisionPairs",
    "openaiMemoryOnArmMainMeasured",
    "openaiMemoryOnArmMainPairs",
    "openaiMemoryOnArmMainRequests",
    "openaiMemoryOnArmMainUnparsedPairs",
  ]);
  assert.deepEqual(
    Object.keys(moving.info).sort(),
    ARM_CONTENT_FIELDS.map((name) => counterKey(key, name)).sort(),
  );
  assert.equal(moving.counters.openaiMemoryOnArmMainMeasured, 1);
  assert.equal(moving.counters.openaiMemoryOnArmMainRequests, 6);
  assert.deepEqual(unmeasuredScenarios(moving.counters), []);
  const stable = splitArmValues(key, { requests: 6, summary }, { stable: true });
  assert.deepEqual(stable.info, {});
  assert.equal(Object.keys(stable.counters).length, 5 + ARM_CONTENT_FIELDS.length);
  for (const value of Object.values(stable.counters)) assert.equal(typeof value, "number");
});
