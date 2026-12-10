import { describe, expect, it } from "vitest";
import {
  CANDIDATE_VERIFY_MAX_ALTERNATIVES,
  OMEGA_CANDIDATE_VERIFY_ENV,
  candidateVerifyEnabled,
  candidateVerifyInstruction,
  candidateVerifyReceipt,
  candidateVerifyResolvedReceipt,
  parseCandidateVerifyResponse,
  selectVerifiedCandidate,
  shouldRunCandidateVerification,
} from "./candidate-verify.js";

function decision(over: Partial<Parameters<typeof shouldRunCandidateVerification>[0]> = {}) {
  return {
    enabled: true,
    researchTurn: true,
    answerEmpty: false,
    truncated: false,
    alreadyRan: false,
    ...over,
  };
}

describe("candidateVerifyEnabled", () => {
  it("is on only for an explicit 1", () => {
    expect(candidateVerifyEnabled({ [OMEGA_CANDIDATE_VERIFY_ENV]: "1" })).toBe(true);
    expect(candidateVerifyEnabled({ [OMEGA_CANDIDATE_VERIFY_ENV]: " 1 " })).toBe(true);
    expect(candidateVerifyEnabled({ [OMEGA_CANDIDATE_VERIFY_ENV]: "0" })).toBe(false);
    expect(candidateVerifyEnabled({})).toBe(false);
  });
});

describe("shouldRunCandidateVerification", () => {
  it("runs once on a research turn with a non-empty answer", () => {
    expect(shouldRunCandidateVerification(decision())).toBe(true);
  });
  it("never fires without the env gate", () => {
    expect(shouldRunCandidateVerification(decision({ enabled: false }))).toBe(false);
  });
  it("never fires outside research turns", () => {
    expect(shouldRunCandidateVerification(decision({ researchTurn: false }))).toBe(false);
  });
  it("never fires on an empty answer", () => {
    expect(shouldRunCandidateVerification(decision({ answerEmpty: true }))).toBe(false);
  });
  it("never fires when the ledger overflowed (absence is unprovable)", () => {
    expect(shouldRunCandidateVerification(decision({ truncated: true }))).toBe(false);
  });
  it("never fires twice in one turn", () => {
    expect(shouldRunCandidateVerification(decision({ alreadyRan: true }))).toBe(false);
  });
});

describe("parseCandidateVerifyResponse", () => {
  it("parses the labeled block: current answer first, then bounded alternatives", () => {
    const parsed = parseCandidateVerifyResponse([
      "Some leading prose the model added despite the instruction.",
      "CURRENT ANSWER: FINAL ANSWER: 4.2 million dollars",
      "CURRENT QUOTE: the bridge rehabilitation cost 4.2 million dollars in 2021",
      "ALTERNATIVE 1: FINAL ANSWER: 9.7 million euros",
      "QUOTE 1: the project closed at 9.7 million euros",
      "ALTERNATIVE 2: none",
      "QUOTE 2: none",
    ].join("\n"));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      answer: "FINAL ANSWER: 4.2 million dollars",
      quote: "the bridge rehabilitation cost 4.2 million dollars in 2021",
      source: "current",
    });
    expect(parsed[1]).toMatchObject({
      answer: "FINAL ANSWER: 9.7 million euros",
      quote: "the project closed at 9.7 million euros",
      source: "alternative",
    });
  });

  it("accumulates multi-line field values until the next label", () => {
    const parsed = parseCandidateVerifyResponse([
      "CURRENT ANSWER: the cost was 4.2 million dollars,",
      "finalized in 2021",
      "CURRENT QUOTE: the bridge rehabilitation",
      "cost 4.2 million dollars in 2021",
    ].join("\n"));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.answer).toBe("the cost was 4.2 million dollars,\nfinalized in 2021");
    expect(parsed[0]?.quote).toBe("the bridge rehabilitation\ncost 4.2 million dollars in 2021");
  });

  it("drops alternatives marked none and caps the count", () => {
    const parsed = parseCandidateVerifyResponse([
      "CURRENT ANSWER: FINAL ANSWER: alpha",
      "CURRENT QUOTE: some quote that is long enough",
      "ALTERNATIVE 1: none",
      "ALTERNATIVE 2: FINAL ANSWER: beta",
      "QUOTE 2: the second quote that is long enough",
      "ALTERNATIVE 3: FINAL ANSWER: gamma",
      "QUOTE 3: the third quote that is long enough",
    ].join("\n"));
    expect(parsed).toHaveLength(1 + CANDIDATE_VERIFY_MAX_ALTERNATIVES);
    expect(parsed.map((candidate) => candidate.source)).toEqual(["current", "alternative", "alternative"]);
    expect(parsed[1]?.answer).toBe("FINAL ANSWER: beta");
    expect(parsed[2]?.answer).toBe("FINAL ANSWER: gamma");
  });

  it("returns no candidates when the model ignored the format", () => {
    expect(parseCandidateVerifyResponse("FINAL ANSWER: just the answer again")).toHaveLength(0);
    expect(parseCandidateVerifyResponse("")).toHaveLength(0);
  });

  it("keeps a candidate whose quote is missing — it can never verify", () => {
    const parsed = parseCandidateVerifyResponse([
      "CURRENT ANSWER: FINAL ANSWER: alpha",
      "CURRENT QUOTE: none",
    ].join("\n"));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.quote).toBe("");
  });
});

describe("selectVerifiedCandidate", () => {
  const draft = "FINAL ANSWER: 4.2 million dollars";
  const presentQuotes = new Set(["quote one present in sources", "quote two present in sources"]);
  const hasQuote = (quote: string): boolean => presentQuotes.has(quote);

  it("keeps the draft when the current answer's quote verifies", () => {
    const selection = selectVerifiedCandidate({
      draft,
      candidates: [
        { answer: draft, quote: "quote one present in sources", source: "current" },
        { answer: "FINAL ANSWER: beta", quote: "unseen quote", source: "alternative" },
      ],
      hasQuote,
    });
    expect(selection).toMatchObject({ answer: draft, replaced: false, verified: true });
  });

  it("ships the first verified alternative when the current answer's quote does not verify", () => {
    const selection = selectVerifiedCandidate({
      draft,
      candidates: [
        { answer: draft, quote: "quote not in sources", source: "current" },
        { answer: "FINAL ANSWER: beta", quote: "quote two present in sources", source: "alternative" },
      ],
      hasQuote,
    });
    expect(selection).toMatchObject({ answer: "FINAL ANSWER: beta", replaced: true, verified: true });
  });

  it("ships the draft unchanged when no candidate verifies", () => {
    const selection = selectVerifiedCandidate({
      draft,
      candidates: [
        { answer: draft, quote: "unseen", source: "current" },
        { answer: "FINAL ANSWER: beta", quote: "also unseen", source: "alternative" },
      ],
      hasQuote,
    });
    expect(selection).toMatchObject({ answer: draft, replaced: false, verified: false });
  });

  it("ships the draft when the model produced no parseable candidates", () => {
    const selection = selectVerifiedCandidate({ draft, candidates: [], hasQuote });
    expect(selection).toMatchObject({ answer: draft, replaced: false, verified: false, candidatesConsidered: 0 });
  });

  it("never substitutes the model's restatement of the current answer for the draft", () => {
    const selection = selectVerifiedCandidate({
      draft,
      candidates: [
        { answer: "FINAL ANSWER: 4.2 million dollars (restated)", quote: "quote one present in sources", source: "current" },
      ],
      hasQuote,
    });
    expect(selection.answer).toBe(draft);
    expect(selection.replaced).toBe(false);
  });

  it("skips candidates with no quote rather than letting them verify vacuously", () => {
    const selection = selectVerifiedCandidate({
      draft,
      candidates: [
        { answer: draft, quote: "", source: "current" },
        { answer: "FINAL ANSWER: beta", quote: "quote two present in sources", source: "alternative" },
      ],
      hasQuote,
    });
    expect(selection).toMatchObject({ answer: "FINAL ANSWER: beta", replaced: true });
  });
});

describe("receipts and instruction", () => {
  it("names the bounds in the opening receipt", () => {
    expect(candidateVerifyReceipt()).toContain(`${CANDIDATE_VERIFY_MAX_ALTERNATIVES} same-evidence alternatives`);
  });
  it("distinguishes verified-kept, verified-replaced, and unresolved outcomes", () => {
    expect(candidateVerifyResolvedReceipt({ answer: "a", replaced: false, verified: true, candidatesConsidered: 1 }))
      .toContain("is present in the opened sources");
    expect(candidateVerifyResolvedReceipt({ answer: "b", replaced: true, verified: true, candidatesConsidered: 2 }))
      .toContain("shipping the verified answer");
    expect(candidateVerifyResolvedReceipt({ answer: "a", replaced: false, verified: false, candidatesConsidered: 2 }))
      .toContain("best-evidence answer unchanged");
  });
  it("instructs a tools-off, same-evidence, labeled-block pass", () => {
    const instruction = candidateVerifyInstruction();
    expect(instruction).toContain("[candidate verification]");
    expect(instruction).toContain("Do NOT call tools");
    expect(instruction).toContain("CURRENT QUOTE:");
    expect(instruction).toContain("ALTERNATIVE 1:");
    expect(instruction).toContain("verbatim");
  });
});
