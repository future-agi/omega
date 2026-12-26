import { describe, expect, it } from "vitest";
import { extractPostingTerms } from "./barmem/posting-index.js";
import { runDreamCycle } from "./dreaming/engine.js";
import { admitAssistantStatements } from "./extract/conversation-facts.js";
import { splitAtomicStatements } from "./ingest/atomic-records.js";
import { chunkProseDocument } from "./ingest/chunk.js";
import type { ConversationFactInput } from "./ingest/index.js";
import { extractPlainClaim } from "./memory-plain-contradictions.js";
import { extractVisualStateAssertions } from "./multimodal/visual-supersession.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

/**
 * How much longer `run` takes for a text four times as long: about 4 when its time grows with the length and about 16
 * when it grows with the square. Each size counts with its best of three runs, and never as less than 5 ms, so that a
 * short pause of the machine is not read as growth.
 */
async function growthForFourTimesTheLength(
  run: (length: number) => unknown,
  length: number,
): Promise<number> {
  const best = async (size: number): Promise<number> => {
    let shortest = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      await run(size);
      shortest = Math.min(shortest, performance.now() - started);
    }
    return Math.max(shortest, 5);
  };
  return (await best(4 * length)) / (await best(length));
}

/** Stores the notes, runs one dream cycle and gives the notes it marked as replaced. */
async function hiddenByDreamCycle(...notes: string[]): Promise<string[]> {
  const store = new InMemoryMemoryStore({ embedder: null });
  for (const content of notes) {
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      kind: "semantic",
      content,
      tags: [],
      importance: 0.5,
    });
  }
  await runDreamCycle(store, { scope: "workspace", decayEviction: false });
  return (await store.list("workspace"))
    .filter((r) => r.metadata?.conflict_resolved === true)
    .map((r) => r.content);
}

/** The relation an assistant statement is stored with, or `undefined` when it is not stored. */
function assistantRelation(content: string, quote = content): unknown {
  const start = content.indexOf(quote);
  const origin = {
    conversationId: "c",
    sessionId: "s",
    turnId: "t",
    turnIndex: 0,
    speaker: "assistant",
  };
  const createdAt = "2026-01-01T00:00:00.000Z";
  const input: ConversationFactInput = {
    records: [
      {
        id: "r",
        scope: "workspace",
        kind: "semantic",
        content,
        tags: [],
        importance: 0.5,
        createdAt,
        updatedAt: createdAt,
        metadata: { source: { ...origin, participants: [] } },
      },
    ],
    sources: [
      { ...origin, recordId: "r", role: "assistant", start: 0, end: content.length, content },
    ],
    participants: [],
    signal: new AbortController().signal,
    assistantStatements: true,
  };
  const supports = [{ recordId: "r", start, end: start + quote.length, quote }];
  const fact = { subject: "assistant", relation: "assistant_said", content: quote, supports };
  return admitAssistantStatements({ facts: [fact] }, input)[0]?.fact.relation;
}

function visualStates(content: string): unknown[] {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const assertions = extractVisualStateAssertions([
    {
      id: "v",
      content,
      scope: "user",
      kind: "semantic",
      tags: [],
      importance: 0.5,
      createdAt,
      updatedAt: createdAt,
    },
  ]);
  return assertions.map((a) => [a.subject, a.value]);
}

const statements = (text: string): string[] => splitAtomicStatements(text).map((span) => span.text);
const chunk = (text: string): unknown =>
  chunkProseDocument({
    id: "d",
    text,
    binding: { scope: "workspace", workspaceId: "w" },
    provenance: { sourceUri: "u", channel: "paste", actor: "a" },
  });

describe("the time for a long text grows with its length", () => {
  it.each<[string, (length: number) => unknown]>([
    ["index terms", (n) => extractPostingTerms(`a${"'".repeat(n)}b`)],
    ["plain claims", (n) => extractPlainClaim({ content: `Bob is ${"!".repeat(n)}x` })],
    ["heading of blanks", (n) => chunk(`# ${" ".repeat(n)}a\u2028x\nbody`)],
    ["heading with a closing marker", (n) => chunk(`# ${"#".repeat(n)}x\nbody`)],
    ["heading with a wide gap", (n) => chunk(`# a${" ".repeat(n)}b\nbody`)],
    [
      "start of a question",
      (n) => assistantRelation(`${" ".repeat(n)}It went home.`, "It went home."),
    ],
    ["end of a question", (n) => assistantRelation(`It went${" ".repeat(n)}home.`)],
    [
      "end of a sentence",
      (n) => assistantRelation(`a${"'".repeat(n)} tea. It went home.`, "It went home."),
    ],
    ["state change", (n) => visualStates(`Moved ${" ".repeat(n)}\0`)],
    ["statement with a long word", (n) => splitAtomicStatements(`${"a'".repeat(n)}, b. C d.`)],
    ["statement of many lines", (n) => splitAtomicStatements(`${"a\n".repeat(2 * n)}x.`)],
    ["statement after list numbers", (n) => splitAtomicStatements(`${"1. ".repeat(2 * n)}x.`)],
    ["statement with line separators", (n) => splitAtomicStatements(`ab ${"\u2028".repeat(n)}x.`)],
  ])("%s", async (_name, run) => {
    expect(await growthForFourTimesTheLength(run, 8_192)).toBeLessThan(9);
  });

  it.each([
    ["closing marks", (n: number) => `Bob is ${"!".repeat(n)}x`],
    ["a wide gap before a second line", (n: number) => `Bob is${" ".repeat(n)}x\ny`],
    [
      "a wide gap before a second line, with another verb",
      (n: number) => `Bob uses${" ".repeat(n)}x\ny`,
    ],
  ])("claims in a dream cycle, %s", async (_name, note) => {
    const cycle = async (length: number): Promise<void> => {
      const store = new InMemoryMemoryStore({ embedder: null });
      await store.put({
        scope: "workspace",
        workspaceId: "w",
        kind: "semantic",
        content: note(length),
        tags: [],
        importance: 0.5,
      });
      await runDreamCycle(store, {
        dryRun: true,
        decayEviction: false,
      });
    };
    expect(await growthForFourTimesTheLength(cycle, 8_192)).toBeLessThan(9);
  });
});

describe("the answers for ordinary text", () => {
  it.each([
    ["a value with a dot", "The release is 2.4", "The release is 2.5"],
    [
      "a second sentence",
      "The office is open. Ask Bob for a key.",
      "The office is open. Ask Carol for a key.",
    ],
    ["a subject that starts with a digit", "2026 budget is approved", "2026 budget is on hold"],
    ["a tab before the verb", "The api\tuses redis", "The api\tuses postgres"],
    ["a line end after the verb", "The orders are not\nrevenue", "The orders are not\nprofit"],
    [
      "the first of two verbs",
      "The deploy script runs on Node 18 and uses pnpm",
      "The deploy script runs on Node 20 and uses pnpm",
    ],
  ])("a dream cycle keeps one of two notes: %s", async (_name, first, second) => {
    expect(await hiddenByDreamCycle(first, second)).toHaveLength(1);
  });

  it.each([
    ["a word that only ends like a verb", "We care about speed", "We care about tests"],
    ["another such word", "Then his plan is ready", "Then his dog is small"],
    [
      "the same first sentence",
      "The nightly build is broken.\n\nMonday: disk full on runner 4",
      "The nightly build is broken.\n\nThursday: expired certificate on the registry",
    ],
  ])("a dream cycle keeps both of two notes: %s", async (_name, first, second) => {
    expect(await hiddenByDreamCycle(first, second)).toEqual([]);
  });

  it.each([
    ["You went to the store, did you.", undefined],
    ["It works, will it.", undefined],
    ["You liked it\u2014didn't you.", undefined],
    ["That is fine, right .", "assistant_said"],
    ["\u{1F44D} Great! I recommend the blue one.", "assistant_recommended"],
    ["\u0130stanbul is great. I recommend it.", "assistant_recommended"],
    ["Use Next.We recommend tea.", "assistant_said"],
    ["I'dsuggest tea.", "assistant_said"],
  ])("the assistant statement %j has the relation %j", (content, relation) => {
    expect(assistantRelation(content)).toBe(relation);
  });

  it("an assistant sentence that ends in a rare letter is not taken as complete", () => {
    expect(
      assistantRelation("We met \u{20BB7}. Then we left.", "We met \u{20BB7}."),
    ).toBeUndefined();
  });

  it.each([
    ["We moved our\u00a0lamp to Berlin", [["lamp", "berlin"]]],
    ["I painted the wall\tto blue", [["wall", "blue"]]],
  ])("the state change %j is found", (content, states) => {
    expect(visualStates(content)).toEqual(states);
  });

  it.each([
    [
      "Hindi",
      "\u092f\u0939 \u090f\u0915 \u0939\u0948\u0964 \u092f\u0939 \u0926\u094b \u0939\u0948\u0964 \u092f\u0939 \u0924\u0940\u0928 \u0939\u0948\u0964",
      3,
    ],
    [
      "Urdu",
      "\u06cc\u06c1 \u0627\u06cc\u06a9 \u06c1\u06d2\u06d4 \u06cc\u06c1 \u062f\u0648 \u06c1\u06d2\u06d4",
      2,
    ],
    [
      "Japanese with a half-width full stop",
      "\u732b\u304c\u3044\u308b\uff61\u72ac\u3082\u3044\u308b\uff61",
      2,
    ],
    ["single carriage returns", "First note\rSecond note\rThird note", 3],
    ["next-line characters", "First note\u0085Second note", 2],
    ["lines that go on in small letters", "the plan\nworks\nwell", 1],
    ["list numbers", "1. 2. The plan works.", 1],
  ])("statements in a text with %s", (_name, text, count) => {
    expect(statements(text)).toHaveLength(count);
  });
});
