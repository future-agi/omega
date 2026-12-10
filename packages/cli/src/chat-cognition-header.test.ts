/**
 * Tests for `chat-cognition-header` — the pre-turn cognition header renderer (S2).
 *
 * All tests are FALSIFIABLE and anti-hollow:
 *   - Test 1: slow-path high_novelty signal produces the SLOW header with the high-novelty prose
 *     (fails if routing is ignored or prose is swapped).
 *   - Test 2: fast-path routine signal produces the FAST header (fails if path is ignored).
 *   - Test 3: EVERY value of the fixed DualProcessRouteReason vocab maps to a non-empty,
 *     DISTINCT prose (fails if any reason renders blank or a placeholder, or two reasons collide).
 *   - Test 4: determinism — same classification → identical string (toEqual).
 *   - Test 5: plain-text (color=false) strips ANSI codes; colored (color=true) contains glyphs.
 */

import { describe, expect, it } from "vitest";
import { classifyCognition } from "./chat-cognition-classify.js";
import { renderCognitionHeader } from "./chat-cognition-header.js";
import type { CognitionClassification } from "./chat-cognition-header.js";

// ---------------------------------------------------------------------------
// Helper: build a classification directly from a signal (DRY across tests)
// ---------------------------------------------------------------------------

function classify(
  novelty: number,
  risk: "low" | "medium" | "high" | "irreversible",
  confidence?: number,
  extra?: Partial<Parameters<typeof classifyCognition>[0]>
): CognitionClassification {
  return classifyCognition({
    signal: confidence !== undefined
      ? { novelty, risk, confidence }
      : { novelty, risk },
    ...extra
  });
}

// ---------------------------------------------------------------------------
// Test 1 — FALSIFIABLE: slow-path high_novelty renders the SLOW header with "high novelty" prose
// ---------------------------------------------------------------------------

describe("renderCognitionHeader — Test 1: slow path high_novelty", () => {
  it("renders the SLOW header for high-novelty signal (plain text)", () => {
    const classification = classify(0.9, "medium");
    // Confirm the classifier actually produced slow + high_novelty (not a stub)
    expect(classification.routing.path).toBe("slow");
    expect(classification.routing.reason).toBe("high_novelty");

    const header = renderCognitionHeader(classification, { color: false });
    // Must contain "slow path" — fails if routing.path is ignored
    expect(header).toContain("slow path");
    // Must contain the high-novelty specific prose — fails if reason is ignored
    expect(header).toContain("high novelty");
    // Must NOT contain "fast path" — fails if path polarity is reversed
    expect(header).not.toContain("fast path");
  });

  it("renders the SLOW header for high-novelty signal (colored)", () => {
    const classification = classify(0.9, "medium");
    const header = renderCognitionHeader(classification, { color: true });
    // The ◆ glyph marks slow path — fails if the slow-path glyph is wrong
    expect(header).toContain("◆");
    expect(header).not.toContain("›");
    // Prose still present inside the ANSI escape codes
    expect(header).toContain("high novelty");
    expect(header).toContain("slow path");
  });
});

// ---------------------------------------------------------------------------
// Test 2 — FALSIFIABLE: fast-path routine signal renders the FAST header
// ---------------------------------------------------------------------------

describe("renderCognitionHeader — Test 2: fast path routine_low_risk", () => {
  it("renders the FAST header for a routine low-risk signal (plain text)", () => {
    const classification = classify(0.1, "low", 0.9);
    expect(classification.routing.path).toBe("fast");
    expect(classification.routing.reason).toBe("routine_low_risk");

    const header = renderCognitionHeader(classification, { color: false });
    expect(header).toContain("fast path");
    expect(header).toContain("routine");
    expect(header).not.toContain("slow path");
  });

  it("renders the FAST header for a routine low-risk signal (colored)", () => {
    const classification = classify(0.1, "low", 0.9);
    const header = renderCognitionHeader(classification, { color: true });
    // The › glyph marks fast path
    expect(header).toContain("›");
    expect(header).not.toContain("◆");
    expect(header).toContain("fast path");
  });

  it("renders the FAST header for budget_constrained reason", () => {
    const classification = classifyCognition({
      signal: { novelty: 0.1, confidence: 0.9, risk: "low", costBudget: 0 }
    });
    expect(classification.routing.path).toBe("fast");
    expect(classification.routing.reason).toBe("budget_constrained");
    const header = renderCognitionHeader(classification, { color: false });
    expect(header).toContain("fast path");
    expect(header).toContain("budget");
  });
});

// ---------------------------------------------------------------------------
// Test 3 — FALSIFIABLE: EVERY DualProcessRouteReason maps to non-empty, DISTINCT prose
// ---------------------------------------------------------------------------

describe("renderCognitionHeader — Test 3: full vocabulary coverage", () => {
  /**
   * All 7 values in DualProcessRouteReason, with the signals required to trigger each.
   * If any value is missing, the test array is incomplete and its prose won't be checked.
   * If any future value is added to the type, a new entry must be added here too.
   */
  const allReasons: Array<{
    reason: string;
    classification: CognitionClassification;
  }> = [
    {
      reason: "routine_low_risk",
      classification: classifyCognition({ signal: { novelty: 0.1, confidence: 0.9, risk: "low" } })
    },
    {
      reason: "budget_constrained",
      classification: classifyCognition({ signal: { novelty: 0.1, confidence: 0.9, risk: "low", costBudget: 0 } })
    },
    {
      reason: "high_novelty",
      classification: classifyCognition({ signal: { novelty: 0.9, risk: "low" } })
    },
    {
      reason: "low_confidence",
      classification: classifyCognition({ signal: { novelty: 0.1, confidence: 0.3, risk: "low" } })
    },
    {
      reason: "unknown_confidence_escalate",
      classification: classifyCognition({
        signal: { novelty: 0.1, risk: "low" },
        policy: { escalateOnUnknownConfidence: true }
      })
    },
    {
      reason: "high_risk",
      classification: classifyCognition({ signal: { novelty: 0.1, confidence: 0.9, risk: "high" } })
    },
    {
      reason: "irreversible_risk",
      classification: classifyCognition({ signal: { novelty: 0.0, confidence: 1.0, risk: "irreversible" } })
    }
  ];

  it("covers all 7 DualProcessRouteReason values", () => {
    expect(allReasons).toHaveLength(7);
  });

  it("every reason maps to a NON-EMPTY prose (fails if any renders blank or placeholder)", () => {
    for (const { reason, classification } of allReasons) {
      // Sanity: the classifier actually produced the expected reason
      expect(classification.routing.reason).toBe(reason);
      const header = renderCognitionHeader(classification, { color: false });
      // Non-empty: must be a non-trivial string
      expect(header.trim().length, `reason '${reason}' rendered empty`).toBeGreaterThan(0);
      // Must contain at least one word of >=3 chars (not just a glyph or whitespace)
      expect(
        /[a-z]{3,}/.test(header),
        `reason '${reason}' header has no readable prose: ${JSON.stringify(header)}`
      ).toBe(true);
    }
  });

  it("every reason maps to a DISTINCT prose string (no two reasons collide)", () => {
    const headers = allReasons.map(({ classification }) =>
      renderCognitionHeader(classification, { color: false })
    );
    const uniqueHeaders = new Set(headers);
    expect(
      uniqueHeaders.size,
      `Expected ${allReasons.length} distinct headers, got ${uniqueHeaders.size}. ` +
      `Headers: ${JSON.stringify(headers, null, 2)}`
    ).toBe(allReasons.length);
  });

  it("slow-path reasons contain 'slow path'; fast-path reasons contain 'fast path'", () => {
    const fastReasons = new Set(["routine_low_risk", "budget_constrained"]);
    const slowReasons = new Set([
      "high_novelty", "low_confidence", "unknown_confidence_escalate", "high_risk", "irreversible_risk"
    ]);

    for (const { reason, classification } of allReasons) {
      const header = renderCognitionHeader(classification, { color: false });
      if (fastReasons.has(reason)) {
        expect(header, `reason '${reason}' should be fast path`).toContain("fast path");
        expect(header, `reason '${reason}' must not say slow`).not.toContain("slow path");
      } else if (slowReasons.has(reason)) {
        expect(header, `reason '${reason}' should be slow path`).toContain("slow path");
        expect(header, `reason '${reason}' must not say fast`).not.toContain("fast path");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Test 4 — FALSIFIABLE: determinism — same classification → identical string
// ---------------------------------------------------------------------------

describe("renderCognitionHeader — Test 4: determinism", () => {
  it("high_novelty slow path: two calls with same classification produce identical string", () => {
    const classification = classify(0.9, "medium");
    const first = renderCognitionHeader(classification, { color: false });
    const second = renderCognitionHeader(classification, { color: false });
    expect(first).toEqual(second);
    // Also confirm with toStrictEqual — same reference in object should not matter
    expect(renderCognitionHeader(classify(0.9, "medium"), { color: false })).toEqual(first);
  });

  it("routine_low_risk fast path: two calls produce identical string", () => {
    const classification = classify(0.1, "low", 0.9);
    const first = renderCognitionHeader(classification, { color: false });
    const second = renderCognitionHeader(classification, { color: false });
    expect(first).toEqual(second);
  });

  it("colored and plain calls are stable across repeated invocations", () => {
    const classification = classify(0.2, "high", 0.9);
    const coloredA = renderCognitionHeader(classification, { color: true });
    const coloredB = renderCognitionHeader(classification, { color: true });
    const plainA = renderCognitionHeader(classification, { color: false });
    const plainB = renderCognitionHeader(classification, { color: false });
    expect(coloredA).toEqual(coloredB);
    expect(plainA).toEqual(plainB);
  });

  it("irreversible_risk: identical classification → identical header regardless of call order", () => {
    const c1 = classifyCognition({ signal: { novelty: 0.0, confidence: 1.0, risk: "irreversible" } });
    const c2 = classifyCognition({ signal: { novelty: 0.0, confidence: 1.0, risk: "irreversible" } });
    // Prove the classifications are identical (toEqual)
    expect(c1).toEqual(c2);
    // Prove the headers are identical
    expect(renderCognitionHeader(c1, { color: false })).toEqual(
      renderCognitionHeader(c2, { color: false })
    );
  });
});

// ---------------------------------------------------------------------------
// Test 5 — plain vs colored output shape
// ---------------------------------------------------------------------------

describe("renderCognitionHeader — color option", () => {
  it("plain text (color=false) contains no ANSI escape codes", () => {
    const classification = classify(0.9, "medium");
    const header = renderCognitionHeader(classification, { color: false });
    // ESC character must not appear
    expect(header).not.toMatch(/\x1b\[/);
  });

  it("colored output (color=true) contains ANSI escape codes", () => {
    const classification = classify(0.9, "medium");
    const header = renderCognitionHeader(classification, { color: true });
    expect(header).toMatch(/\x1b\[/);
  });

  it("plain text path still has the 2-space left indent", () => {
    const fastClassification = classify(0.1, "low", 0.9);
    const slowClassification = classify(0.9, "medium");
    expect(renderCognitionHeader(fastClassification, { color: false })).toMatch(/^ {2}/);
    expect(renderCognitionHeader(slowClassification, { color: false })).toMatch(/^ {2}/);
  });

  it("plain text contains · separator between path label and prose", () => {
    const classification = classify(0.1, "low", 0.9);
    const header = renderCognitionHeader(classification, { color: false });
    expect(header).toContain("·");
  });
});
