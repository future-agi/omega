import { describe, expect, it } from "vitest";

const load = () => import("./accessibility-features.js");
const QUESTION = "What did Maria say about Lisbon in June 2025?";
const GOLD = "Maria said something about Lisbon in June 2025, and it went well.";

describe("accessibility features: a pure function of the question and the carried items", () => {
  it("gold present with high overlap reads high", async () => {
    const { accessibilityFeatures } = await load();
    const features = accessibilityFeatures(QUESTION, [GOLD, "The sky was blue today."]);
    expect(features.level).toBe("high");
    expect(features.entitySupport).toBe(true);
    expect(features.dateCoverage).toBe(1);
    expect(features.coverage).toBeGreaterThan(0.5);
  });

  it("gold absent reads low", async () => {
    const { accessibilityFeatures } = await load();
    const features = accessibilityFeatures(QUESTION, ["The sky was blue today.", "Pat bought bread on Sunday."]);
    expect(features.level).toBe("low");
    expect(features.entitySupport).toBe(false);
    expect(features.coverage).toBe(0);
  });

  it("a question with no year or month has date coverage 1", async () => {
    const { accessibilityFeatures } = await load();
    expect(accessibilityFeatures("What did Maria say about Lisbon?", [GOLD]).dateCoverage).toBe(1);
  });

  it("a question date no carried item holds lowers the date coverage and the level", async () => {
    const { accessibilityFeatures } = await load();
    const features = accessibilityFeatures("What did Maria say about Lisbon in March 2019?", ["Maria said something about Lisbon, and it went well."]);
    expect(features.dateCoverage).toBe(0);
    expect(features.level).toBe("low");
  });

  it("the margin follows the order the items are given (rank order), best first", async () => {
    const { accessibilityFeatures } = await load();
    const strong = "Maria said something about Lisbon in June 2025.";
    const weak = "Maria was mentioned once.";
    expect(accessibilityFeatures(QUESTION, [strong, weak]).margin).toBeGreaterThan(0);
    expect(accessibilityFeatures(QUESTION, [weak, strong]).margin).toBeLessThan(0);
    expect(accessibilityFeatures(QUESTION, [strong]).margin).toBeGreaterThan(0);
  });

  it("question scaffolding words are not cues: a plain slot question whose content words are all carried reads high", async () => {
    const { accessibilityFeatures } = await load();
    const features = accessibilityFeatures("What is my monthly rent?", ["my monthly rent is 1800 usd", "my monthly rent is 2100 usd"]);
    expect(features.coverage).toBe(1);
    expect(features.level).toBe("high");
  });

  it("exports the thresholds and a line that names only the level", async () => {
    const mod = await load();
    expect(mod.ACCESSIBILITY_COVERAGE_HIGH).toBeGreaterThan(0);
    expect(mod.ACCESSIBILITY_DATE_COVERAGE_HIGH).toBeGreaterThan(0);
    expect(mod.accessibilityLine("high")).toBe("Accessibility (lexical overlap of question words with the memories above): high");
    expect(mod.accessibilityLine("low")).toBe("Accessibility (lexical overlap of question words with the memories above): low");
  });
});
