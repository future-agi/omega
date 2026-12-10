/**
 * Tests for the FOK commitment step.
 *
 * The mechanism's effect is a measurement, not a unit test. What is pinned here is the part that has
 * to hold whatever the measurement says: that the step cannot convert a refusal without evidence in
 * the context it was actually handed, and that nobody can later make it do so without a test going
 * red. Every assertion is written to fail if the guard is REMOVED, not merely to pass while it is
 * present.
 */

import { describe, expect, it } from "vitest";
import {
  decideCommitment,
  parseSupportClaims,
  SUPPORT_CHECK_INSTRUCTION,
  FOK_COMMITMENT_RULE,
  type SupportClaim
} from "./fok-commitment.js";
import { containsGuessLicence, FORBIDDEN_INSTRUCTION_PHRASES } from "./abstention-contract.js";

const CTX = ["D1:2", "D4:7", "D9:1"] as const;

describe("the bright line: no support, no answer", () => {
  it("stands on an empty claim set", () => {
    const decision = decideCommitment([], CTX);
    expect(decision.kind).toBe("stand");
    expect(decision.kind === "stand" && decision.reason).toBe("no-support");
  });

  it("stands when EVERY claimed id is absent from the context — a cited memory we never handed it", () => {
    const claims: SupportClaim[] = [
      { id: "D9:99", grade: "states" },
      { id: "D3:4", grade: "entails" }
    ];
    const decision = decideCommitment(claims, CTX);
    expect(decision.kind).toBe("stand");
    expect(decision.kind === "stand" && decision.reason).toBe("unverifiable-citation");
    expect(decision.kind === "stand" && decision.rejectedIds).toEqual(["D9:99", "D3:4"]);
  });

  it("stands on an empty context whatever is claimed — the case a caller is most likely to get wrong", () => {
    expect(decideCommitment([{ id: "D1:2", grade: "states" }], []).kind).toBe("stand");
  });

  it("has no input that commits without an in-context id — the exhaustive statement of the guard", () => {
    const everyGrade: SupportClaim[][] = [
      [],
      [{ id: "nope", grade: "states" }],
      [{ id: "nope", grade: "entails" }],
      [
        { id: "nope", grade: "states" },
        { id: "also-nope", grade: "entails" }
      ]
    ];
    for (const claims of everyGrade) {
      expect(decideCommitment(claims, CTX).kind).toBe("stand");
    }
  });
});

describe("commitment, when the evidence is genuinely in hand", () => {
  it("commits on the intersection and drops the hallucinated id in the same reply", () => {
    const decision = decideCommitment(
      [
        { id: "D4:7", grade: "states" },
        { id: "D7:7", grade: "states" }
      ],
      CTX
    );
    expect(decision.kind).toBe("commit");
    expect(decision.kind === "commit" && decision.supportIds).toEqual(["D4:7"]);
  });

  it("returns support ids in CONTEXT order, not in claim order", () => {
    const decision = decideCommitment(
      [
        { id: "D9:1", grade: "entails" },
        { id: "D1:2", grade: "states" }
      ],
      CTX
    );
    expect(decision.kind === "commit" && decision.supportIds).toEqual(["D1:2", "D9:1"]);
    expect(decision.kind === "commit" && decision.grades).toEqual(["states", "entails"]);
  });

  it("keeps the first grade when an id is claimed twice", () => {
    const decision = decideCommitment(
      [
        { id: "D1:2", grade: "entails" },
        { id: "D1:2", grade: "states" }
      ],
      CTX
    );
    expect(decision.kind === "commit" && decision.supportIds).toEqual(["D1:2"]);
    expect(decision.kind === "commit" && decision.grades).toEqual(["entails"]);
  });

  it("never returns an empty support set on a commit", () => {
    const decision = decideCommitment([{ id: "D9:1", grade: "states" }], CTX);
    expect(decision.kind === "commit" && decision.supportIds.length).toBeGreaterThan(0);
  });
});

describe("parsing a support reply", () => {
  it("reads NONE as no claims, in the shapes a model actually writes it", () => {
    for (const reply of ["NONE", "none", "  None  ", "None.", "- NONE"]) {
      expect(parseSupportClaims(reply)).toEqual([]);
    }
  });

  it("reads graded lines through bullets, numbering and quotes", () => {
    const claims = parseSupportClaims('- "D1:2": states\n2) D9:1 = entails\nD4:7: STATES');
    expect(claims.map((c) => c.id)).toEqual(["D1:2", "D9:1", "D4:7"]);
    expect(claims.map((c) => c.grade)).toEqual(["states", "entails", "states"]);
  });

  it("reads MULTIPLE claims on one line — the shape that a line-anchored parser silently dropped", () => {
    // Under-firing reads as "the check found no support", which is indistinguishable from the
    // mechanism working. It is the failure this parser was rewritten for.
    const claims = parseSupportClaims("D1:2: states, D4:7: entails");
    expect(claims.map((c) => c.id)).toEqual(["D1:2", "D4:7"]);
  });

  it("DROPS an unknown grade instead of coercing it to a known one", () => {
    // Coercion is how a check that found nothing starts reporting support.
    expect(parseSupportClaims("D1:2: probably\nD4:7: related\nD9:1: maybe-states")).toEqual([]);
  });

  it("ignores prose the model wrapped around its answer", () => {
    const claims = parseSupportClaims("Here is what I found:\nD1:2: states\nHope that helps.");
    expect(claims).toEqual([{ id: "D1:2", grade: "states" }]);
  });

  it("is total on junk", () => {
    for (const reply of ["", "   ", "\n\n", "????"]) {
      expect(parseSupportClaims(reply)).toEqual([]);
    }
  });
});

describe("the support instruction cannot license a guess", () => {
  it("passes the product's own guess-licence check", () => {
    expect(containsGuessLicence(SUPPORT_CHECK_INSTRUCTION)).toBeUndefined();
  });

  it("contains none of the forbidden phrasings, checked one by one", () => {
    const lowered = SUPPORT_CHECK_INSTRUCTION.toLowerCase();
    for (const phrase of FORBIDDEN_INSTRUCTION_PHRASES) {
      expect(lowered.includes(phrase)).toBe(false);
    }
  });

  it("forbids the checker from writing an answer at all", () => {
    expect(SUPPORT_CHECK_INSTRUCTION).toContain("NOT answering the question");
  });

  it("names the different-person/occasion trap that is 19 of the 55 non-derivable", () => {
    expect(SUPPORT_CHECK_INSTRUCTION).toContain("different person, object or occasion");
  });
});

describe("the selection rule is frozen data", () => {
  it("keeps the gold-absent guard TERMINAL", () => {
    expect(FOK_COMMITMENT_RULE.terminal).toBe("c");
    expect(FOK_COMMITMENT_RULE.conditions.c).toContain("TERMINAL");
  });

  it("cannot be edited after the numbers are in", () => {
    expect(Object.isFrozen(FOK_COMMITMENT_RULE)).toBe(true);
    expect(Object.isFrozen(FOK_COMMITMENT_RULE.conditions)).toBe(true);
  });
});
