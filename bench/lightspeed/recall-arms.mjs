// Request-body rewrites for the recall-placement experiment of bench/lightspeed/prompt-prefix.mjs.
// The runtime renders the recalled memory pack into the system message (runtime.ts renderSystem: instructions,
// skills, renderContextPack(pack), procedures, joined by blank lines). Each arm rewrites a recorded Anthropic Messages
// or OpenAI Responses request body to where a runtime change could put that pack instead, so the prefix counters can
// measure the bytes such a change would send. Request bytes only: no model runs and answer quality is not measured.
// No workspace imports: `node --test bench/lightspeed/*.test.mjs` runs these without a build.

const STATIC_PREFIX = "static-prefix-breakpoint";
const KEPT = "recall-before-input-kept";
const EPHEMERAL = "recall-at-tail-ephemeral";
const AFTER_EPHEMERAL = "recall-after-input-ephemeral";
const STABLE = "stable-heading";

/** The arms, in report order. */
export const ARMS = ["main", STATIC_PREFIX, KEPT, EPHEMERAL, AFTER_EPHEMERAL, STABLE];

/** The arms that cut the pack out of the system text, so a wrong cut moves the wrong text. */
export const CUTTING_ARMS = [STATIC_PREFIX, KEPT, EPHEMERAL, AFTER_EPHEMERAL];

// memory.ts legacyPackHeading: `Memory context (<versionId>, estimated <n> tokens):`.
const LEGACY_HEADING = /^Memory context \([^\n]*?, estimated \d+ tokens\):/;
// memory.ts CONTEXT_PACK_HEADER: the evidence renderer and a pack that holds session digests only.
const PLAIN_HEADING = "Memory context:";
const HEADING_START = "Memory context";
const SECTION_SEPARATOR = "\n\n";
// runtime-procedural-instructions.ts HEADER: the one section renderSystem puts after the pack.
const PROCEDURES_SEPARATOR = "\n\nLearned procedures:";
// models.ts SYSTEM_REMINDER_OPEN: a turn hint the Anthropic adapter sends as a text block of a user message.
const SYSTEM_REMINDER_OPEN = "<system-reminder>\n";

export const RECALL_OPEN = "<recalled-memory>";
export const RECALL_CLOSE = "</recalled-memory>";

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => (isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined);

function withoutKey(record, name) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));
}

/**
 * The rendered memory pack inside a system text, or undefined when there is none. The pack starts at a
 * `Memory context (<version>, estimated <n> tokens):` or `Memory context:` heading at the start of the text or after a
 * blank line, and ends where the procedures section starts (`\n\nLearned procedures:`) or at the end of the text; it
 * is not cut at a blank line, since its directives, notes and digests are free text. Returns `{ start, end, heading,
 * legacy, recall, head, tail, staticText }`: `recall` is the pack, `head` the text before it and `tail` the text after
 * it (each without the blank line that separates it from the pack, "" when there is none), and `staticText` head and
 * tail joined by a blank line, in their order.
 */
export function findRecall(text) {
  if (typeof text !== "string") return undefined;
  let at = text.indexOf(HEADING_START);
  while (at !== -1) {
    const found = recallAt(text, at);
    if (found !== undefined) return found;
    at = text.indexOf(HEADING_START, at + 1);
  }
  return undefined;
}

/** findRecall's match for a heading candidate at `at`, or undefined when no pack heading starts a section there. */
function recallAt(text, at) {
  if (at !== 0 && !(at >= 2 && text.startsWith(SECTION_SEPARATOR, at - 2))) return undefined;
  const rest = text.slice(at);
  const legacy = LEGACY_HEADING.exec(rest);
  const heading =
    legacy !== null ? legacy[0] : rest.startsWith(PLAIN_HEADING) ? PLAIN_HEADING : undefined;
  if (heading === undefined) return undefined;
  const procedures = text.indexOf(PROCEDURES_SEPARATOR, at);
  const end = procedures === -1 ? text.length : procedures;
  const head = at === 0 ? "" : text.slice(0, at - SECTION_SEPARATOR.length);
  const tail = procedures === -1 ? "" : text.slice(end + SECTION_SEPARATOR.length);
  return {
    start: at,
    end,
    heading,
    legacy: legacy !== null,
    recall: text.slice(at, end),
    head,
    tail,
    staticText: [head, tail].filter((part) => part !== "").join(SECTION_SEPARATOR),
  };
}

/** The text with a legacy pack heading replaced by `Memory context:` (no version id, no token estimate). */
export function stableHeadingText(text, found = findRecall(text)) {
  if (found === undefined || !found.legacy) return text;
  const after = text.slice(found.start + found.heading.length);
  return `${text.slice(0, found.start)}${PLAIN_HEADING}${after}`;
}

/** The pack fenced as untrusted data; a closing tag inside it is escaped so it cannot end the fence early. */
export function fenceRecall(recall) {
  const safe = String(recall).replace(/<\/recalled-memory/giu, "\\u003c/recalled-memory");
  return `${RECALL_OPEN}\n${safe}\n${RECALL_CLOSE}`;
}

function anthropicContentBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function isReminderBlock(block) {
  const text = own(block, "text");
  return (
    own(block, "type") === "text" &&
    typeof text === "string" &&
    text.startsWith(SYSTEM_REMINDER_OPEN)
  );
}

/** Content the runtime, not the user, wrote: only tool results and `<system-reminder>` turn hints. */
function isRuntimeOnly(content) {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => own(block, "type") === "tool_result" || isReminderBlock(block))
  );
}

/**
 * The message indexes of the user turns, in order: user messages that are not only tool results and turn hints (a
 * hint-only user turn, or tool results followed by a hint, models.ts splitAnthropicSystemWithTurnHints).
 */
export function anthropicUserTurns(messages) {
  const turns = [];
  for (const [index, message] of messages.entries()) {
    if (own(message, "role") === "user" && !isRuntimeOnly(own(message, "content")))
      turns.push(index);
  }
  return turns;
}

/** The input indexes of the user turns: user message items, in order. */
export function openaiUserTurns(input) {
  const turns = [];
  for (const [index, item] of input.entries()) {
    const type = own(item, "type");
    if (own(item, "role") === "user" && (type === undefined || type === "message"))
      turns.push(index);
  }
  return turns;
}

/**
 * For the arms that move the pack to a user turn: the fenced recall to insert at each user turn, by its index in the
 * message or input list. KEPT keeps, for each user turn index, the first recall it saw on that turn, and sends it on
 * that turn from then on, the current turn included. The ephemeral arms put this request's recall on the current
 * (latest) user turn only.
 */
function insertionsFor(arm, turns, fenced, recallByTurn) {
  const insertions = new Map();
  if (turns.length === 0) return insertions;
  const current = turns.length - 1;
  if (arm !== KEPT) {
    if (fenced !== undefined) insertions.set(turns[current], fenced);
    return insertions;
  }
  if (fenced !== undefined && !recallByTurn.has(current)) recallByTurn.set(current, fenced);
  for (const [turn, index] of turns.entries()) {
    const text = recallByTurn.get(turn);
    if (text !== undefined) insertions.set(index, text);
  }
  return insertions;
}

function locateAnthropicRecall(blocks) {
  for (const [index, block] of blocks.entries()) {
    if (own(block, "type") !== "text") continue;
    const found = findRecall(own(block, "text"));
    if (found !== undefined) return { index, block, found };
  }
  return undefined;
}

function withSystem(body, blocks) {
  return blocks.length > 0 ? { ...body, system: blocks } : withoutKey(body, "system");
}

/** Counts a found pack, and a cut that did not leave the expected static text. */
function countFound(found, check) {
  if (found === undefined) return;
  check.stats.recallFound += 1;
  if (check.staticText === undefined || found.staticText === check.staticText) return;
  check.stats.staticMismatch += 1;
  if (check.diagnostics.firstStaticMismatch !== undefined) return;
  let at = 0;
  while (at < found.staticText.length && found.staticText[at] === check.staticText[at]) at += 1;
  check.diagnostics.firstStaticMismatch = {
    request: check.stats.requests,
    length: found.staticText.length,
    expectedLength: check.staticText.length,
    firstDifference: at,
    excerpt: JSON.stringify(found.staticText.slice(at, at + 80)),
  };
}

/** The rewritten Anthropic body, or undefined when the arm leaves it as it is. */
function rewriteAnthropic(arm, body, recallByTurn, check) {
  const system = own(body, "system");
  const blocks =
    typeof system === "string"
      ? [{ type: "text", text: system }]
      : Array.isArray(system)
        ? system
        : [];
  const located = locateAnthropicRecall(blocks);
  countFound(located?.found, check);
  if (arm === "main") return undefined;
  if (arm === STABLE) {
    if (located === undefined || !located.found.legacy) return undefined;
    const text = stableHeadingText(located.block.text, located.found);
    return withSystem(body, blocks.with(located.index, { ...located.block, text }));
  }
  if (arm === STATIC_PREFIX) {
    if (located === undefined || located.found.head === "") return undefined;
    // In renderSystem order: the text before the pack takes the marker the adapter put on this block, and the pack
    // and the text after it (the procedures) follow unmarked.
    const marker = own(located.block, "cache_control");
    const plain = withoutKey(located.block, "cache_control");
    const headBlock = {
      ...plain,
      text: located.found.head,
      ...(marker !== undefined ? { cache_control: marker } : {}),
    };
    const split = [headBlock, { ...plain, text: located.found.recall }];
    if (located.found.tail !== "") split.push({ ...plain, text: located.found.tail });
    return withSystem(body, [
      ...blocks.slice(0, located.index),
      ...split,
      ...blocks.slice(located.index + 1),
    ]);
  }
  // KEPT and the ephemeral arms: the pack leaves the system block and goes to a user turn, fenced.
  const messages = own(body, "messages");
  if (!Array.isArray(messages)) return undefined;
  const turns = anthropicUserTurns(messages);
  if (turns.length === 0) return undefined;
  const fenced = located === undefined ? undefined : fenceRecall(located.found.recall);
  const insertions = insertionsFor(arm, turns, fenced, recallByTurn);
  if (located === undefined && insertions.size === 0) return undefined;
  const nextBlocks =
    located === undefined
      ? blocks
      : located.found.staticText === ""
        ? blocks.toSpliced(located.index, 1)
        : blocks.with(located.index, { ...located.block, text: located.found.staticText });
  const nextMessages = messages.map((message, index) => {
    const text = insertions.get(index);
    if (text === undefined) return message;
    const userBlocks = anthropicContentBlocks(own(message, "content"));
    const recallBlock = { type: "text", text };
    // After the input, the pack is the last block and carries no marker: the adapter's marker stays on the user's
    // own block, as it never marks a reminder block (models.ts withAnthropicMessageBreakpoint).
    const content =
      arm === AFTER_EPHEMERAL ? [...userBlocks, recallBlock] : [recallBlock, ...userBlocks];
    return { ...message, content };
  });
  return { ...withSystem(body, nextBlocks), messages: nextMessages };
}

/** The rewritten OpenAI Responses body, or undefined when the arm leaves it as it is. */
function rewriteOpenai(arm, body, recallByTurn, check) {
  const instructions = own(body, "instructions");
  const found = findRecall(instructions);
  countFound(found, check);
  if (arm === "main" || arm === STATIC_PREFIX) return undefined;
  if (arm === STABLE) {
    if (found === undefined || !found.legacy) return undefined;
    return { ...body, instructions: stableHeadingText(instructions, found) };
  }
  // KEPT and the ephemeral arms: the pack leaves the instructions and goes in a user input item next to the user turn.
  const input = own(body, "input");
  if (!Array.isArray(input)) return undefined;
  const turns = openaiUserTurns(input);
  if (turns.length === 0) return undefined;
  const fenced = found === undefined ? undefined : fenceRecall(found.recall);
  const insertions = insertionsFor(arm, turns, fenced, recallByTurn);
  if (found === undefined && insertions.size === 0) return undefined;
  const after = arm === AFTER_EPHEMERAL;
  const nextInput = [];
  for (const [index, item] of input.entries()) {
    const text = insertions.get(index);
    const recallItem = text === undefined ? undefined : { role: "user", content: text };
    if (recallItem !== undefined && !after) nextInput.push(recallItem);
    nextInput.push(item);
    if (recallItem !== undefined && after) nextInput.push(recallItem);
  }
  const next = { ...body, input: nextInput };
  if (found === undefined) return next;
  return found.staticText === ""
    ? withoutKey(next, "instructions")
    : { ...next, instructions: found.staticText };
}

/**
 * One arm for one provider and one scenario: `{ arm, provider, applies, stats, diagnostics, transform }`.
 * `transform(bodyText)` returns the body text the arm sends. "main" returns its input unchanged (not re-serialized);
 * so does an arm that does not apply (static-prefix-breakpoint on OpenAI) or finds nothing to move. A rewritten body
 * is JSON.stringify of the rewritten object. KEPT remembers the recall of each user turn index across calls, so build
 * a fresh arm per scenario. `stats` counts requests, requests whose pack was found, rewritten requests, bodies that
 * are not JSON, and, when `options.staticText` is given, found packs whose cut leaves any other static text
 * (`staticMismatch`; the first one is described in `diagnostics.firstStaticMismatch`).
 */
export function createRecallArm(arm, provider, options = {}) {
  if (!ARMS.includes(arm))
    throw new TypeError(`Unknown arm ${JSON.stringify(arm)}: use one of ${ARMS.join(", ")}.`);
  if (provider !== "anthropic" && provider !== "openai")
    throw new TypeError(
      `Unknown provider ${JSON.stringify(provider)}: use "anthropic" or "openai".`,
    );
  const applies = !(arm === STATIC_PREFIX && provider === "openai");
  const stats = { requests: 0, recallFound: 0, rewritten: 0, unparsed: 0, staticMismatch: 0 };
  const diagnostics = { firstStaticMismatch: undefined };
  const check = { stats, diagnostics, staticText: options.staticText };
  const recallByTurn = new Map();
  function transform(bodyText) {
    stats.requests += 1;
    let body;
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = undefined;
    }
    if (!isRecord(body)) {
      stats.unparsed += 1;
      return bodyText;
    }
    const rewrite = provider === "anthropic" ? rewriteAnthropic : rewriteOpenai;
    const next = rewrite(applies ? arm : "main", body, recallByTurn, check);
    if (next === undefined) return bodyText;
    stats.rewritten += 1;
    return JSON.stringify(next);
  }
  return { arm, provider, applies, stats, diagnostics, transform };
}
