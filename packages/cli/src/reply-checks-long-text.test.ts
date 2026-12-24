import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  candidateResolutionMatchesPresentedAnswer,
  candidateResolutionUnresolvedAnswer,
  parseCandidateResolutionOutput,
  SOCIETY_CANDIDATE_RESOLUTION_MARKER,
} from "./chat/candidate-resolution.js";
import { parseCandidateVerifyResponse } from "./chat/candidate-verify.js";
import { detectGoalOutcome } from "./chat/goal-loop.js";
import { parseIndependentReviewText } from "./chat/independent-review-parse.js";
import { responseScopeFidelityGate } from "./chat/response-scope-fidelity.js";
import { tokenizeTrajectoryText } from "./chat/trajectdb-bridge.js";
import { parseGraderScore } from "./learn-loop-evaluation.js";
import {
  normalizeSocietyCandidate,
  societyCandidateReconciliation,
} from "./society/candidate-reconciliation.js";
import { societyMemberOutputConcern } from "./society/member-output-check.js";

const LS = "\u2028";

/** The best of three times for one text; one run is enough when it is already slow. */
async function bestTime(run: (text: string) => unknown, text: string): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3 && (round === 0 || best < 500); round += 1) {
    const start = performance.now();
    await run(text);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Eight times the text may take about eight times as long. The bound leaves room for a busy machine. */
async function expectGrowsWithLength(
  run: (text: string) => unknown,
  make: (repeats: number) => string,
  repeats: number,
): Promise<void> {
  const small = await bestTime(run, make(repeats / 2));
  const large = await bestTime(run, make(repeats * 4));
  expect(large).toBeLessThan(small * 24 + 150);
}

const between = (head: string, unit: string, tail: string) => (repeats: number) =>
  head + unit.repeat(repeats) + tail;
const scope = (text: string) => responseScopeFidelityGate("decode the message", text);
const presented = (text: string, selectedCandidate: string) =>
  candidateResolutionMatchesPresentedAnswer(
    { status: "supported", selectedCandidate } as unknown as Parameters<
      typeof candidateResolutionMatchesPresentedAnswer
    >[0],
    text,
  );
const reconcile = (text: string) =>
  societyCandidateReconciliation({ workers: [{ unitId: "a", output: text }], synthesized: text });

describe("reading a long model reply takes time in proportion to its length", () => {
  const readers: readonly [
    string,
    (text: string) => unknown,
    (repeats: number) => string,
    number,
  ][] = [
    [
      "spaces in a candidate resolution",
      parseCandidateResolutionOutput,
      between(`${SOCIETY_CANDIDATE_RESOLUTION_MARKER}{x`, " ", "y"),
      12_288,
    ],
    [
      "spaces in a candidate field",
      parseCandidateVerifyResponse,
      between("QUOTE:", " ", `a${LS}b`),
      8_192,
    ],
    [
      "many lines in a candidate field",
      parseCandidateVerifyResponse,
      between("QUOTE:", "\nx", ""),
      32_768,
    ],
    [
      "blank lines before a presented answer",
      (text) => presented(text, "42"),
      between("", "\n", "x"),
      12_288,
    ],
    [
      "blank lines before an open answer",
      candidateResolutionUnresolvedAnswer,
      between("", "\n", "x"),
      12_288,
    ],
    ["a long fence line", detectGoalOutcome, between("", "`", `a${LS}b`), 12_288],
    [
      "spaces in a review finding",
      parseIndependentReviewText,
      between("high", " ", `a${LS}b`),
      320,
    ],
    [
      "spaces after a review bullet",
      parseIndependentReviewText,
      between("- ", " ", `a${LS}b`),
      12_288,
    ],
    [
      "spaces in a review verdict",
      parseIndependentReviewText,
      between("verdict:", " ", `a${LS}b`),
      12_288,
    ],
    [
      "spaces in a review summary",
      parseIndependentReviewText,
      between("summary:", " ", `a${LS}b`),
      12_288,
    ],
    ["blank lines before a final answer", scope, between("", "\n", "x"), 12_288],
    ["spaces in a final answer", scope, between("FINAL ANSWER: x", " ", "y"), 12_288],
    ["dashes in a word", tokenizeTrajectoryText, between("a", "-", "x"), 12_288],
    ["spaces in a grader reply", parseGraderScore, between("0.5", " ", "x"), 12_288],
    ["blank lines before a worker's answer", reconcile, between("", "\n", "x"), 12_288],
    ["spaces in a candidate", normalizeSocietyCandidate, between("a", " ", "b"), 12_288],
    ["full stops in a candidate", normalizeSocietyCandidate, between("a", ".", "b"), 12_288],
    [
      "spaces in a member's result",
      (text) => societyMemberOutputConcern(text, 0),
      between("{x", " ", "y"),
      12_288,
    ],
  ];
  for (const [name, run, make, repeats] of readers) {
    it(name, () => expectGrowsWithLength(run, make, repeats), 60_000);
  }
});

describe("what the readers say about a reply", () => {
  it("reads a candidate block line by line", () => {
    expect(
      parseCandidateVerifyResponse("CURRENT ANSWER: 42\nCURRENT QUOTE: the answer is 42"),
    ).toEqual([{ answer: "42", quote: "the answer is 42", source: "current" }]);
    expect(
      parseCandidateVerifyResponse(
        "CURRENT ANSWER: 42\nand more\n\nCURRENT QUOTE:\nthe answer\nis 42",
      ),
    ).toEqual([{ answer: "42\nand more", quote: "the answer\nis 42", source: "current" }]);
  });

  it("finds a final answer below its marker, also when the marker is wrapped", () => {
    const said = 'Applying the shift gives: "meet beside the old fountain at noon"\n';
    for (const marker of [
      "FINAL ANSWER:\n",
      "FINAL ANSWER:\r\n\r\n",
      "FINAL\nANSWER: ",
      "FINAL ANSWER\n: ",
    ]) {
      expect(scope(`${said}${marker}old fountain`)).toMatchObject({
        mismatch: true,
        terminalAnswer: "old fountain",
      });
    }
  });

  it("reads the answer a reply presents", () => {
    for (const reply of [
      "FINAL ANSWER: 42",
      "FINAL ANSWER: 41\n\n \r\n FINAL\nANSWER\n:\n42 \nas said",
      "\n\t\u2028Final answer:42",
    ]) {
      expect(presented(reply, "42")).toBe(true);
      expect(candidateResolutionUnresolvedAnswer(reply)).toBe("FINAL ANSWER: unresolved");
    }
    for (const reply of ["The FINAL ANSWER: 42", "see\rFINAL ANSWER: 42"]) {
      expect(presented(reply, "42")).toBe(false);
      expect(candidateResolutionUnresolvedAnswer(reply)).not.toContain("FINAL ANSWER");
    }
  });

  it("compares candidates without the spaces around commas and the marks at the end", () => {
    expect(normalizeSocietyCandidate(" 12 ,\n 14,18  And\u00a0 20 ?!. ")).toBe("12,14,18 and 20 ");
    expect(normalizeSocietyCandidate("A ,, b;")).toBe("a,,b");
  });

  it("reads a lone carriage return and a line separator as text inside a line", () => {
    for (const inside of ["\r", LS]) {
      expect(detectGoalOutcome(`\`\`\`a${inside}b\nthe goal is complete`)).toBe("met");
      expect(parseIndependentReviewText(`- high: a${inside}b`).findings).toEqual([]);
    }
    expect(detectGoalOutcome("```a\nthe goal is complete")).toBe("continue");
    expect(parseIndependentReviewText("- high: a.ts:3 is wrong").findings).toHaveLength(1);
  });

  it("reads a grader's score only from plain text or a json fence", () => {
    expect(parseGraderScore("```json\n0.5\n```")).toBe(0.5);
    expect(parseGraderScore("```JSON\n0.5\n```")).toBeUndefined();
  });
});
