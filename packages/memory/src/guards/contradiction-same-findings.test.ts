/** The quick look before the comparison leaves out only notes that cannot match: the findings are those of a full comparison. */
import { describe, expect, it } from "vitest";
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
const found = (candidate: string, notes: readonly string[]): readonly string[] =>
  detectContradictions({ scope, content: { text: candidate } }, notes.map(noteOf)).map(
    ({ existingEventId, overlap }) => `${existingEventId} ${overlap}`,
  );

const SCHEDULE =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|utc|gmt|est|pst|am|pm|canary|blue|green|rolling|direct|enabled|disabled|true|false|allow|deny|always|never|\d{1,2}:\d{2})\b/i;

/** The same rules without the quick look: every pair is cut into tokens and read for a claim. */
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

describe("the quick look before the comparison", () => {
  it("finds the same as a full comparison in 5,000 notes", () => {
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
    const notes = Array.from({ length: 5_000 }, note);
    let conflicts = 0;
    for (let index = 0; index < 60; index += 1) {
      const candidate = note();
      const expected = fullComparison(candidate, notes);
      conflicts += expected.length;
      expect(found(candidate, notes), candidate).toEqual(expected);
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
    expect(found(candidate, [prior])).toEqual(fullComparison(candidate, [prior]));
    expect(found(prior, [candidate])).toEqual(fullComparison(prior, [candidate]));
  });
});
