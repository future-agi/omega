// Small tests for the recall-placement arms. Run: node --test "bench/lightspeed/*.test.mjs"
import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheSegments, compareCachePairs } from "./prefix-lib.mjs";
import {
  ARMS,
  CUTTING_ARMS,
  RECALL_CLOSE,
  RECALL_OPEN,
  anthropicUserTurns,
  createRecallArm,
  fenceRecall,
  findRecall,
  openaiUserTurns,
  stableHeadingText,
} from "./recall-arms.mjs";

const STATIC = "static-prefix-breakpoint";
const KEPT = "recall-before-input-kept";
const EPHEMERAL = "recall-at-tail-ephemeral";
const AFTER = "recall-after-input-ephemeral";
const STABLE = "stable-heading";

const MARK = { type: "ephemeral", ttl: "1h" };
const TOOL = { name: "t", description: "d", input_schema: { type: "object" } };
const INSTRUCTIONS = "Be brief.";

/** A pack with the legacy heading (memory.ts legacyPackHeading) and one row per record. */
function pack(version, rows) {
  const lines = rows.map((row, index) => `- [mem:${index}] [session] ${row}`);
  const heading = `Memory context (${version}, estimated ${rows.length * 10} tokens):`;
  return [heading, "Relevant memory: facts you already know.", ...lines].join("\n");
}

const PACK_2 = pack("ctxv_00000002", ["My project is called Lantern."]);
const PACK_3 = pack("ctxv_00000003", ["My project is called Lantern.", "Noted, reply 1."]);
// The system text of each turn: no recall on the first turn, then a pack that changes every turn.
const SYSTEMS = [INSTRUCTIONS, `${INSTRUCTIONS}\n\n${PACK_2}`, `${INSTRUCTIONS}\n\n${PACK_3}`];
const CONVERSATION = ["hi", "ok 1", "next", "ok 2", "last"];

function textBlock(text, marked) {
  return marked ? { type: "text", text, cache_control: MARK } : { type: "text", text };
}

/** An Anthropic Messages body as a marked request goes out: cache_control on the tool, system and last block. */
function anthropicBody(system, texts) {
  return {
    model: "m",
    max_tokens: 10,
    messages: texts.map((text, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [textBlock(text, index === texts.length - 1)],
    })),
    system: [textBlock(system, true)],
    tools: [{ ...TOOL, cache_control: MARK }],
  };
}

/** An OpenAI Responses body: instructions, plain-text input items and one function tool. */
function openaiBody(instructions, texts) {
  return {
    model: "m",
    instructions,
    input: texts.map((text, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: text,
    })),
    tools: [{ type: "function", name: "t", parameters: { type: "object" } }],
  };
}

const BUILDERS = { anthropic: anthropicBody, openai: openaiBody };

/** The three requests of the scripted conversation, as body strings: turn n holds the first 2n - 1 texts. */
function conversation(build) {
  return SYSTEMS.map((system, turn) => {
    const texts = CONVERSATION.slice(0, 2 * turn + 1);
    return JSON.stringify(build(system, texts));
  });
}

/** One fresh arm applied to every body in order, as the recording fetch applies it. */
function applyArm(name, provider, bodies) {
  const arm = createRecallArm(name, provider);
  return { arm, bodies: bodies.map((body) => arm.transform(body)) };
}

test("ARMS lists the six arms in report order, and CUTTING_ARMS the ones that cut the pack out", () => {
  assert.deepEqual(ARMS, ["main", STATIC, KEPT, EPHEMERAL, AFTER, STABLE]);
  assert.deepEqual(CUTTING_ARMS, [STATIC, KEPT, EPHEMERAL, AFTER]);
});

test("findRecall finds the legacy and plain headings and ends the pack at the procedures section", () => {
  const legacy = findRecall(SYSTEMS[1]);
  assert.equal(legacy.start, INSTRUCTIONS.length + 2);
  assert.equal(legacy.end, SYSTEMS[1].length);
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.recall, PACK_2);
  assert.equal(legacy.staticText, INSTRUCTIONS);
  assert.equal(legacy.head, INSTRUCTIONS);
  assert.equal(legacy.tail, "");
  const plainPack = "Memory context:\nRelevant memory (evidence):\n- [mem:a] [session] x";
  const plain = findRecall(`${INSTRUCTIONS}\n\n${plainPack}`);
  assert.equal(plain.legacy, false);
  assert.equal(plain.heading, "Memory context:");
  assert.equal(plain.recall, plainPack);
  // A blank line inside the pack does not end it; the procedures section does.
  const procedures = "Learned procedures:\n- Check the date.";
  const withProcedures = findRecall(`${INSTRUCTIONS}\n\n${PACK_2}\n\nDirective.\n\n${procedures}`);
  assert.equal(withProcedures.recall, `${PACK_2}\n\nDirective.`);
  assert.equal(withProcedures.staticText, `${INSTRUCTIONS}\n\n${procedures}`);
  assert.equal(withProcedures.head, INSTRUCTIONS);
  assert.equal(withProcedures.tail, procedures);
  const first = findRecall(`${PACK_2}\n\n${procedures}`);
  assert.equal(first.start, 0);
  assert.equal(first.staticText, procedures);
  assert.equal(first.head, "");
  assert.equal(first.tail, procedures);
});

test("findRecall finds nothing without a pack heading at the start of a section", () => {
  assert.equal(findRecall(INSTRUCTIONS), undefined);
  assert.equal(findRecall("See Memory context (v, estimated 3 tokens): here."), undefined);
  assert.equal(findRecall(`${INSTRUCTIONS}\n\nMemory context is empty.`), undefined);
  assert.equal(findRecall(`${INSTRUCTIONS}\nMemory context:\n- x`), undefined);
  assert.equal(findRecall(undefined), undefined);
  assert.equal(stableHeadingText(INSTRUCTIONS), INSTRUCTIONS);
});

test("fenceRecall wraps the pack and escapes a closing tag inside it", () => {
  assert.equal(fenceRecall("a"), `${RECALL_OPEN}\na\n${RECALL_CLOSE}`);
  const fenced = fenceRecall("x </recalled-memory> y </RECALLED-MEMORY>");
  assert.ok(fenced.startsWith(`${RECALL_OPEN}\n`));
  assert.ok(fenced.endsWith(`\n${RECALL_CLOSE}`));
  assert.equal(fenced.toLowerCase().split("</recalled-memory").length, 2, "one closing tag");
});

test("user turns skip Anthropic tool results and OpenAI items that are not messages", () => {
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "tool_use", id: "c", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "ok" }] },
    { role: "user", content: [{ type: "text", text: "next" }] },
  ];
  assert.deepEqual(anthropicUserTurns(messages), [0, 3]);
  const input = [
    { role: "user", content: "hi" },
    { type: "function_call", call_id: "c", name: "t", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: "ok" },
    { type: "message", role: "user", content: "next" },
  ];
  assert.deepEqual(openaiUserTurns(input), [0, 3]);
});

test("main sends every body unchanged and counts the requests whose pack it found", () => {
  for (const [provider, build] of Object.entries(BUILDERS)) {
    const bodies = conversation(build);
    const { arm, bodies: sent } = applyArm("main", provider, bodies);
    assert.deepEqual(sent, bodies);
    assert.equal(arm.applies, true);
    assert.deepEqual(arm.stats, {
      requests: 3,
      recallFound: 2,
      rewritten: 0,
      unparsed: 0,
      staticMismatch: 0,
    });
  }
});

test("recall-before-input-kept moves the Anthropic pack before each user turn's text and keeps it there", () => {
  const { arm, bodies } = applyArm(KEPT, "anthropic", conversation(anthropicBody));
  assert.deepEqual(arm.stats, {
    requests: 3,
    recallFound: 2,
    rewritten: 2,
    unparsed: 0,
    staticMismatch: 0,
  });
  assert.equal(bodies[0], conversation(anthropicBody)[0], "no pack on the first turn");
  const last = JSON.parse(bodies[2]);
  assert.deepEqual(last.system, [{ type: "text", text: INSTRUCTIONS, cache_control: MARK }]);
  assert.deepEqual(last.messages[0].content, [{ type: "text", text: "hi" }]);
  assert.deepEqual(last.messages[2].content, [
    { type: "text", text: fenceRecall(PACK_2) },
    { type: "text", text: "next" },
  ]);
  assert.deepEqual(last.messages[4].content, [
    { type: "text", text: fenceRecall(PACK_3) },
    { type: "text", text: "last", cache_control: MARK },
  ]);
  assert.equal(JSON.parse(bodies[1]).messages[2].content[0].text, fenceRecall(PACK_2));
});

test("recall-at-tail-ephemeral carries the pack on the latest Anthropic user turn only", () => {
  const { arm, bodies } = applyArm(EPHEMERAL, "anthropic", conversation(anthropicBody));
  assert.equal(arm.stats.rewritten, 2);
  const last = JSON.parse(bodies[2]);
  assert.equal(last.system[0].text, INSTRUCTIONS);
  assert.deepEqual(last.messages[2].content, [{ type: "text", text: "next" }]);
  assert.deepEqual(last.messages[4].content, [
    { type: "text", text: fenceRecall(PACK_3) },
    { type: "text", text: "last", cache_control: MARK },
  ]);
});

test("Anthropic cache order: kept recall reads the earlier request's entry, ephemeral stops at system, main at tools", () => {
  const original = conversation(anthropicBody);
  const kept = applyArm(KEPT, "anthropic", original).bodies;
  const ephemeral = applyArm(EPHEMERAL, "anthropic", original).bodies;
  const pair = (bodies) => compareCachePairs("anthropic", bodies)[1];
  const segments = (body) => cacheSegments("anthropic", JSON.parse(body));
  assert.equal(pair(kept).cacheLookbackBytes, segments(kept[1]).bytes);
  assert.equal(pair(ephemeral).cacheLookbackBytes, segments(ephemeral[2]).breakpoints[1]);
  assert.equal(pair(original).cacheLookbackBytes, segments(original[2]).breakpoints[0]);
  // The breakpoint-only measure cannot tell kept from ephemeral: neither marks a block it shares.
  assert.equal(pair(kept).cacheReusableBytes, pair(ephemeral).cacheReusableBytes);
});

test("on OpenAI, kept and ephemeral move the pack into a user input item before the user turn", () => {
  const original = conversation(openaiBody);
  const kept = applyArm(KEPT, "openai", original).bodies;
  const last = JSON.parse(kept[2]);
  assert.equal(last.instructions, INSTRUCTIONS);
  const contents = last.input.map((item) => item.content);
  assert.deepEqual(contents, [
    "hi",
    "ok 1",
    fenceRecall(PACK_2),
    "next",
    "ok 2",
    fenceRecall(PACK_3),
    "last",
  ]);
  const roles = last.input.map((item) => item.role);
  assert.deepEqual(roles, ["user", "assistant", "user", "user", "assistant", "user", "user"]);
  const ephemeral = applyArm(EPHEMERAL, "openai", original).bodies;
  const tail = JSON.parse(ephemeral[2]).input.map((item) => item.content);
  assert.deepEqual(tail, ["hi", "ok 1", "next", "ok 2", fenceRecall(PACK_3), "last"]);
  const pair = (bodies) => compareCachePairs("openai", bodies)[1];
  assert.equal(pair(kept).cacheReusableBytes, cacheSegments("openai", JSON.parse(kept[1])).bytes);
  assert.ok(pair(kept).cacheReusableBytes > pair(ephemeral).cacheReusableBytes);
  assert.ok(pair(ephemeral).cacheReusableBytes > pair(original).cacheReusableBytes);
});

test("static-prefix-breakpoint splits the Anthropic system block and moves its marker to the static part", () => {
  const { arm, bodies } = applyArm(STATIC, "anthropic", conversation(anthropicBody));
  assert.equal(arm.stats.rewritten, 2);
  assert.deepEqual(JSON.parse(bodies[1]).system, [
    { type: "text", text: INSTRUCTIONS, cache_control: MARK },
    { type: "text", text: PACK_2 },
  ]);
  const openai = applyArm(STATIC, "openai", conversation(openaiBody));
  assert.equal(openai.arm.applies, false);
  assert.deepEqual(openai.bodies, conversation(openaiBody));
  assert.equal(openai.arm.stats.rewritten, 0);
  assert.equal(openai.arm.stats.recallFound, 2);
});

test("stable-heading drops the version id and token estimate and keeps the pack in place", () => {
  const anthropic = applyArm(STABLE, "anthropic", conversation(anthropicBody)).bodies;
  const system = JSON.parse(anthropic[1]).system;
  const text = stableHeadingText(SYSTEMS[1]);
  assert.deepEqual(system, [{ type: "text", text, cache_control: MARK }]);
  assert.ok(text.startsWith(`${INSTRUCTIONS}\n\nMemory context:\nRelevant memory`));
  const openai = applyArm(STABLE, "openai", conversation(openaiBody)).bodies;
  const instructions = JSON.parse(openai[2]).instructions;
  assert.equal(instructions, stableHeadingText(SYSTEMS[2]));
  assert.ok(!instructions.includes("ctxv_"));
  assert.ok(instructions.endsWith(PACK_3.slice(PACK_3.indexOf("\n"))));
});

test("a system text that is only the pack leaves no system field behind when the pack moves", () => {
  const body = JSON.stringify(anthropicBody(PACK_2, ["hi"]));
  const moved = JSON.parse(createRecallArm(KEPT, "anthropic").transform(body));
  assert.equal(moved.system, undefined);
  assert.equal(moved.messages[0].content[0].text, fenceRecall(PACK_2));
  assert.equal(createRecallArm(STATIC, "anthropic").transform(body), body);
  const openai = JSON.stringify(openaiBody(PACK_2, ["hi"]));
  const sent = JSON.parse(createRecallArm(EPHEMERAL, "openai").transform(openai));
  assert.equal(sent.instructions, undefined);
  assert.equal(sent.input[0].content, fenceRecall(PACK_2));
});

test("every arm leaves a body without a pack, or that is not JSON, unchanged", () => {
  for (const [provider, build] of Object.entries(BUILDERS)) {
    const plain = JSON.stringify(build(INSTRUCTIONS, ["hi"]));
    for (const name of ARMS) {
      const arm = createRecallArm(name, provider);
      assert.equal(arm.transform(plain), plain);
      assert.equal(arm.transform("not json"), "not json");
      assert.deepEqual(arm.stats, {
        requests: 2,
        recallFound: 0,
        rewritten: 0,
        unparsed: 1,
        staticMismatch: 0,
      });
    }
  }
  assert.throws(() => createRecallArm("other", "anthropic"), TypeError);
  assert.throws(() => createRecallArm("main", "other"), TypeError);
});

test("recall-after-input-ephemeral puts the pack after the latest Anthropic user text, unmarked", () => {
  const { arm, bodies } = applyArm(AFTER, "anthropic", conversation(anthropicBody));
  assert.equal(arm.stats.rewritten, 2);
  const last = JSON.parse(bodies[2]);
  assert.deepEqual(last.system, [{ type: "text", text: INSTRUCTIONS, cache_control: MARK }]);
  assert.deepEqual(last.messages[2].content, [{ type: "text", text: "next" }]);
  assert.deepEqual(last.messages[4].content, [
    { type: "text", text: "last", cache_control: MARK },
    { type: "text", text: fenceRecall(PACK_3) },
  ]);
});

test("after the input, the next request reads the earlier last-message entry on both providers", () => {
  const anthropic = applyArm(AFTER, "anthropic", conversation(anthropicBody)).bodies;
  const pair = compareCachePairs("anthropic", anthropic)[1];
  const prev = cacheSegments("anthropic", JSON.parse(anthropic[1]));
  assert.equal(pair.cacheLookbackBytes, prev.breakpoints.at(-1), "the last-message breakpoint");
  assert.equal(pair.cacheDecisionBytes, pair.cacheLookbackBytes);
  const before = applyArm(EPHEMERAL, "anthropic", conversation(anthropicBody)).bodies;
  const beforePair = compareCachePairs("anthropic", before)[1];
  assert.ok(pair.cacheLookbackBytes > beforePair.cacheLookbackBytes);
  const openai = applyArm(AFTER, "openai", conversation(openaiBody)).bodies;
  const input = JSON.parse(openai[2]).input;
  const contents = input.map((item) => item.content);
  assert.deepEqual(contents, ["hi", "ok 1", "next", "ok 2", "last", fenceRecall(PACK_3)]);
  const roles = input.map((item) => item.role);
  assert.deepEqual(roles, ["user", "assistant", "user", "assistant", "user", "user"]);
  // The earlier input is hi, ok 1, next, then its pack: the user item "next" ends one segment before.
  const previousUserEnd = cacheSegments("openai", JSON.parse(openai[1])).ends.at(-2);
  const openaiPair = compareCachePairs("openai", openai)[1];
  assert.equal(openaiPair.cacheDecisionBytes, previousUserEnd);
  assert.ok(openaiPair.cacheReusableBytes >= previousUserEnd);
});

test("a user message that holds only turn hints or tool results is not a user turn", () => {
  const reminder = { type: "text", text: "<system-reminder>\nCheck.\n</system-reminder>" };
  const result = { type: "tool_result", tool_use_id: "c", content: "ok" };
  const opening = [
    { role: "user", content: [textBlock("hi")] },
    { role: "assistant", content: [textBlock("ok 1")] },
  ];
  const messages = [
    ...opening,
    { role: "user", content: [reminder] },
    { role: "user", content: [textBlock("next")] },
    { role: "assistant", content: [{ type: "tool_use", id: "c", name: "t", input: {} }] },
    { role: "user", content: [result, reminder] },
    { role: "assistant", content: [textBlock("ok 2")] },
    { role: "user", content: [textBlock("last", true)] },
  ];
  assert.deepEqual(anthropicUserTurns(messages), [0, 3, 7]);
  // KEPT keys each pack by user turn: the hint-only message in between does not shift it.
  const arm = createRecallArm(KEPT, "anthropic");
  const body = (system, list) => ({
    model: "m",
    system: [textBlock(system, true)],
    messages: list,
  });
  const turnTwo = [...opening, { role: "user", content: [textBlock("next", true)] }];
  arm.transform(JSON.stringify(body(SYSTEMS[1], turnTwo)));
  const later = JSON.parse(arm.transform(JSON.stringify(body(SYSTEMS[2], messages))));
  assert.deepEqual(later.messages[2].content, [reminder]);
  assert.deepEqual(later.messages[3].content, [
    { type: "text", text: fenceRecall(PACK_2) },
    textBlock("next"),
  ]);
  assert.deepEqual(later.messages[5].content, [result, reminder]);
  assert.deepEqual(later.messages[7].content, [
    { type: "text", text: fenceRecall(PACK_3) },
    textBlock("last", true),
  ]);
});

test("recall-before-input-kept sends a turn's first pack on every call of that turn", () => {
  const call = (system, messages) =>
    JSON.stringify({ model: "m", system: [textBlock(system, true)], messages });
  const first = call(SYSTEMS[1], [{ role: "user", content: [textBlock("hi", true)] }]);
  const result = { type: "tool_result", tool_use_id: "c", content: "ok", cache_control: MARK };
  const second = call(SYSTEMS[2], [
    { role: "user", content: [textBlock("hi")] },
    { role: "assistant", content: [{ type: "tool_use", id: "c", name: "t", input: {} }] },
    { role: "user", content: [result] },
  ]);
  const packOnTurn = (name) => {
    const arm = createRecallArm(name, "anthropic");
    arm.transform(first);
    const sent = JSON.parse(arm.transform(second));
    assert.deepEqual(sent.system, [{ type: "text", text: INSTRUCTIONS, cache_control: MARK }]);
    return sent.messages[0].content[0].text;
  };
  assert.equal(packOnTurn(KEPT), fenceRecall(PACK_2), "kept: the turn's first pack");
  assert.equal(packOnTurn(EPHEMERAL), fenceRecall(PACK_3), "ephemeral: this request's pack");
});

test("static-prefix-breakpoint keeps renderSystem order when procedures follow the pack", () => {
  const procedures = "Learned procedures:\n- Check the date.";
  const body = JSON.stringify(anthropicBody(`${SYSTEMS[1]}\n\n${procedures}`, ["hi"]));
  const sent = JSON.parse(createRecallArm(STATIC, "anthropic").transform(body));
  assert.deepEqual(sent.system, [
    { type: "text", text: INSTRUCTIONS, cache_control: MARK },
    { type: "text", text: PACK_2 },
    { type: "text", text: procedures },
  ]);
});

test("with an expected static text, a cut that leaves other text is counted and described", () => {
  const exact = createRecallArm(KEPT, "anthropic", { staticText: INSTRUCTIONS });
  for (const body of conversation(anthropicBody)) exact.transform(body);
  assert.equal(exact.stats.staticMismatch, 0);
  assert.equal(exact.diagnostics.firstStaticMismatch, undefined);
  const other = createRecallArm(KEPT, "openai", { staticText: "Be kind." });
  for (const body of conversation(openaiBody)) other.transform(body);
  assert.equal(other.stats.recallFound, 2);
  assert.equal(other.stats.staticMismatch, 2);
  assert.deepEqual(other.diagnostics.firstStaticMismatch, {
    request: 2,
    length: INSTRUCTIONS.length,
    expectedLength: 8,
    firstDifference: 3,
    excerpt: JSON.stringify("brief."),
  });
});
