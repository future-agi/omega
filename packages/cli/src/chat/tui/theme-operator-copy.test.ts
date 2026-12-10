import { describe, expect, it } from "vitest";
import { TUI_THEME_NAMES } from "./theme.js";
import {
  TUI_SKIN_OPERATOR_GLOSSES,
  TUI_THEME_OPERATOR_GLOSSES,
  themeGlossIsHonest
} from "./theme-operator-copy.js";
import { slashArgChoices } from "./slash-args.js";

describe("TUI theme operator copy (VIS-TUI-03)", () => {
  it("every named theme gloss is copper-honest — no aurora teal / sky / violet / cyberpunk", () => {
    for (const name of TUI_THEME_NAMES) {
      const gloss = TUI_THEME_OPERATOR_GLOSSES[name];
      expect(gloss, `${name} must have an operator gloss`).toBeTruthy();
      expect(themeGlossIsHonest(gloss!), `${name} still advertises a retired hue: ${gloss}`).toBe(true);
    }
  });

  it("slash /theme choice summaries do not advertise retired hues", () => {
    const choices = slashArgChoices("/theme");
    expect(choices.length).toBeGreaterThan(0);
    for (const choice of choices) {
      expect(themeGlossIsHonest(choice.summary), `/theme ${choice.value} slash summary lies: ${choice.summary}`).toBe(true);
    }
  });

  it("skin gloss carries no lying hue, and no leftover neon sentence", () => {
    expect(themeGlossIsHonest(TUI_SKIN_OPERATOR_GLOSSES.default!)).toBe(true);
  });
});
