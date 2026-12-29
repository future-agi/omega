/** Older notes that cannot match are left out before the comparison: the findings are those of a full comparison. */
import { describe, expect, it, vi } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import type { MemoryEvent } from "../event-log/types.js";
import { extractPlainClaim } from "../memory-plain-contradictions.js";
import {
  FINGERPRINT_JACCARD_THRESHOLD,
  MIN_SHARED_TOKENS,
  MIN_SUBJECT_PREFIX_TOKENS,
  PREFIX_JACCARD_THRESHOLD,
  detectContradictions,
  normalizeTokens,
} from "./contradiction.js";

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const noteOf = (text: string, index: number): MemoryEvent =>
  ({ id: `mev-${index}`, kind: "claim", scope, content: { text } }) as unknown as MemoryEvent;
const found = (candidate: string, notes: readonly MemoryEvent[]): readonly string[] =>
  detectContradictions({ scope, content: { text: candidate } }, notes).map(
    ({ existingEventId, overlap }) => `${existingEventId} ${overlap}`,
  );

const SCHEDULE =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|utc|gmt|est|pst|am|pm|canary|blue|green|rolling|direct|enabled|disabled|true|false|allow|deny|always|never|\d{1,2}:\d{2})\b/i;

/** The same rules with nothing left out: every pair is cut into tokens and read for a claim. */
function fullComparison(candidate: string, notes: readonly string[]): readonly string[] {
  const results: string[] = [];
  notes.forEach((raw, index) => {
    const [a, b] = [candidate.trim(), raw.trim()];
    if (a === "" || b === "") return;
    const [tokensA, tokensB] = [normalizeTokens(a), normalizeTokens(b)];
    const [setA, setB] = [new Set(tokensA), new Set(tokensB)];
    if (setA.size < MIN_SHARED_TOKENS || setB.size < MIN_SHARED_TOKENS) return;
    const shared = [...setA].filter((token) => setB.has(token)).length;
    const overlap = shared / (setA.size + setB.size - shared);
    let prefix = 0;
    while (prefix < Math.min(tokensA.length, tokensB.length) && tokensA[prefix] === tokensB[prefix])
      prefix += 1;
    const differ = setA.size > shared && setB.size > shared;
    const near =
      (shared >= MIN_SHARED_TOKENS && overlap >= FINGERPRINT_JACCARD_THRESHOLD) ||
      (overlap >= PREFIX_JACCARD_THRESHOLD &&
        (prefix >= MIN_SUBJECT_PREFIX_TOKENS ||
          (prefix >= 2 && shared >= 3 && SCHEDULE.test(a) && SCHEDULE.test(b))));
    const [claimA, claimB] = [extractPlainClaim({ content: a }), extractPlainClaim({ content: b })];
    const claims =
      claimA !== undefined &&
      claimB !== undefined &&
      claimA.key === claimB.key &&
      claimA.value !== claimB.value &&
      (claimA.explicitSupersession || differ);
    if ((near && differ) || claims)
      results.push(`mev-${index} ${Math.round(overlap * 1000) / 1000}`);
  });
  return results;
}

/** Numbers that are the same in every run. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
}

const WHO = [
  "Alice",
  "The api gateway",
  "Bob's team",
  "  the  billing service",
  "We",
  "It",
  "Update: Alice",
  "As of 2026-01-02, Alice",
  "Zoë",
  "Mia-Lou",
  "THE API GATEWAY",
];
const DOES = [
  "lives in",
  "moved to",
  "works at",
  "uses",
  "switched to",
  "is",
  "is now",
  "moved from Paris to",
  "no longer lives in",
  "prefers",
  "deploys on",
  "runs on",
  "has",
];
const WHAT = [
  "Paris",
  "Berlin",
  "Acme",
  "Postgres 16",
  "monday 10:30",
  "friday",
  "the blue canary",
  "500 per minute",
  "100 per minute",
  "green",
  "C++",
  "İstanbul",
  "naïve tests",
  "tea.",
  "Paris; used to live in Rome",
  "always enabled",
  "foo foo foo",
];

describe("the older notes a new one is compared with", () => {
  it("finds the same as a full comparison in 2,000 notes", () => {
    const pick = numbers(20261225);
    const one = (list: readonly string[]): string => list[pick(list.length)]!;
    const note = (): string => {
      const text = `${one(WHO)} ${one(DOES)} ${one(WHAT)}`;
      const more = pick(4);
      return more === 0
        ? `${text} and ${one(WHAT)}`
        : more === 1
          ? `${text}, ${one(WHO)} ${one(DOES)} ${one(WHAT)}`
          : more === 2
            ? text.toUpperCase()
            : text;
    };
    const notes = Array.from({ length: 2_000 }, note);
    const events = notes.map(noteOf); // the same events for every save, as a log hands them over
    let conflicts = 0;
    for (let index = 0; index < 60; index += 1) {
      const candidate = note();
      const expected = fullComparison(candidate, notes);
      conflicts += expected.length;
      expect(found(candidate, events), candidate).toEqual(expected);
    }
    expect(conflicts).toBeGreaterThan(1_000);
  }, 120_000);

  it.each([
    ["the same word three times", "foo foo foo x", "foo foo foo y"],
    ["a subject of filler words only", "It is on", "It is off"],
    [
      "a subject written with other spaces and capitals",
      "the  API   gateway uses Postgres",
      "THE api GATEWAY switched to MySQL",
    ],
    [
      "a note with a date in front",
      "Alice lives in Rome",
      "Update: as of 2026-01-02, Alice moved to Berlin",
    ],
    [
      "words that only stand inside longer ones",
      "art is long today",
      "Bartok's party was belonging to Friday",
    ],
    ["one shared word", "limit is 100", "limit was raised"],
    [
      "letters that change their length in lower case",
      "İzmir office opens monday 9:00",
      "İzmir office opens friday 9:00",
    ],
  ])("agrees with it on %s", (_what, candidate, prior) => {
    expect(found(candidate, [noteOf(prior, 0)])).toEqual(fullComparison(candidate, [prior]));
    expect(found(prior, [noteOf(candidate, 0)])).toEqual(fullComparison(prior, [candidate]));
  });

  it("reads each older note once, not again at every save", () => {
    const events = Array.from({ length: 1_000 }, (_, index) =>
      noteOf(`Case ${index} uses colour${index} with shape${index} and size${index}`, index),
    );
    events.push(noteOf("The api gateway uses Postgres", 1_000));
    expect(found("The api gateway switched to MySQL", events)).toEqual(["mev-1000 0.333"]);

    const cuts = vi.spyOn(String.prototype, "toLowerCase");
    let again: readonly string[];
    let count: number;
    try {
      again = found("The api gateway switched to SQLite", events);
      count = cuts.mock.calls.length;
    } finally {
      cuts.mockRestore();
    }
    expect(again).toEqual(["mev-1000 0.333"]);
    expect(count).toBeLessThan(50);
  });

  it("reads a note again when its text is another one", () => {
    const event = { ...noteOf("The api gateway uses Postgres", 0) } as {
      content: { text: string };
    };
    const events = [event as unknown as MemoryEvent];
    expect(found("The api gateway switched to MySQL", events)).toHaveLength(1);
    event.content = { text: "Lunch is at noon on fridays" };
    expect(found("The api gateway switched to MySQL", events)).toEqual([]);
  });
});
