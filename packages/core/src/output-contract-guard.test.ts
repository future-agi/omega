import { describe, expect, it } from "vitest";
import {
  extractOutputContract,
  validateOutputContract,
} from "./output-contract-guard.js";

describe("output-contract-guard", () => {
  it("flags and suggests stripping percent sign when forbidden", () => {
    const spec = extractOutputContract(
      "What was the annual percent change? Don't put the percent sign in your answer. Round to 2 decimal places.",
    );
    expect(spec.forbidPercentSign).toBe(true);
    expect(spec.decimalPlaces).toBe(2);

    const bad = validateOutputContract("6.57%", spec);
    expect(bad.ok).toBe(false);
    expect(bad.violations.map((v) => v.code)).toContain("unexpected_percent_sign");
    expect(bad.normalizedSuggestion).toBe("6.57");

    const good = validateOutputContract("6.57", spec);
    expect(good.ok).toBe(true);
  });

  it("validates article omission and normalizes leading articles", () => {
    const spec = extractOutputContract(
      "What type of geographical feature is this? Give the name without any article.",
    );
    expect(spec.omitArticle).toBe(true);

    const bad = validateOutputContract("a river", spec);
    expect(bad.ok).toBe(false);
    expect(bad.violations[0]?.code).toBe("leading_article_present");
    expect(bad.normalizedSuggestion).toBe("river");

    expect(validateOutputContract("river", spec).ok).toBe(true);
  });

  it("validates dd/mm/yyyy date format and First Name Initial. Last Name format", () => {
    const dateSpec = extractOutputContract("Give the birthday in dd/mm/yyyy format.");
    expect(validateOutputContract("1920-01-06", dateSpec).ok).toBe(false);
    expect(validateOutputContract("06/01/1920", dateSpec).ok).toBe(true);

    const nameSpec = extractOutputContract(
      "Answer using the format First Name Initial. Last Name.",
    );
    const badName = validateOutputContract("Catherine J. Collins", nameSpec);
    expect(badName.ok).toBe(false);
    expect(badName.normalizedSuggestion).toBe("C. Collins");
    expect(validateOutputContract("C. Collins", nameSpec).ok).toBe(true);
  });

  it("validates alphabetical comma-separated lists and decimal precision", () => {
    const listSpec = extractOutputContract(
      "Provide a comma-separated list in alphabetical order.",
    );
    const badList = validateOutputContract("Wisconsin, Louisiana", listSpec);
    expect(badList.ok).toBe(false);
    expect(badList.normalizedSuggestion).toBe("Louisiana, Wisconsin");
    expect(validateOutputContract("Louisiana, Wisconsin", listSpec).ok).toBe(true);

    const roundSpec = extractOutputContract("Round to one decimal place. Just give the number.");
    const badRound = validateOutputContract("3", roundSpec);
    expect(badRound.ok).toBe(false);
    expect(badRound.normalizedSuggestion).toBe("3.0");
    expect(validateOutputContract("3.0", roundSpec).ok).toBe(true);
  });
});
