import { describe, expect, it } from "vitest";
import { renderTuiHelp } from "../slash.js";
import { SLASH_CORE_TIER } from "../slash-discovery.js";
import { slashArgChoices } from "../slash-args.js";

describe("story: /settings help is a settings dump, not a theme panel", () => {
  it("help and core-tier copy name the dump, not a fake theme/keys overlay", () => {
    const help = renderTuiHelp();
    expect(help).toContain("/settings");
    expect(help).toContain("show effective settings");
    expect(help).not.toMatch(/theme, keys, and display/i);
    const settings = SLASH_CORE_TIER.find((c) => c.token === "/settings");
    expect(settings?.summary).toMatch(/show effective settings/i);
    expect(settings?.summary).toContain("/theme");
    expect(settings?.summary).toContain("/keys");
  });

  it("named /theme choices do not advertise teal or green for the default palettes", () => {
    const color = slashArgChoices("/theme").find((c) => c.value === "color");
    const matrix = slashArgChoices("/theme").find((c) => c.value === "matrix");
    expect(color?.summary.toLowerCase()).toMatch(/neutral/);
    expect(color?.summary.toLowerCase()).not.toMatch(/\bteal\b|\bgreen\b/);
    const forge = slashArgChoices("/theme").find((c) => c.value === "forge");
    expect(forge?.summary.toLowerCase()).toMatch(/warm dark|copper/);
    expect(matrix?.summary.toLowerCase()).not.toMatch(/green|cyberpunk|teal/);
  });
});
