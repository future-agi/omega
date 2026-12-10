// The Future AGI look (STUDIO-10X §3, §6): Inter from this origin, accent #7857FC, the same dark tokens for the system
// choice and the explicit one, filled buttons readable in both themes (white on #7857FC is 4.6:1), and the theme cycle.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nextThemeChoice } from "./theme.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(dir, "studio.css"), "utf8");
const block = (selector: string) => {
  const at = css.indexOf(selector);
  return css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at)).trim();
};
const tokens = (body: string) => Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2]!.trim()]));

function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("the theme", () => {
  const light = tokens(block(":root {"));
  const systemDark = tokens(block(':root:not([data-theme="light"])'));
  const dark = tokens(block(':root[data-theme="dark"]'));

  it("loads Inter (400, 500, 600) from files beside it, and uses it for the body", () => {
    for (const weight of [400, 500, 600]) {
      expect(css).toContain(`font-weight: ${weight}; font-display: swap; src: url("./fonts/inter-latin-${weight}-normal.woff2") format("woff2")`);
      expect(readFileSync(path.join(dir, "fonts", `inter-latin-${weight}-normal.woff2`)).subarray(0, 4).toString("latin1")).toBe("wOF2");
    }
    expect(readFileSync(path.join(dir, "fonts", "INTER-LICENSE.txt"), "utf8")).toContain("SIL Open Font License");
    expect(block("body {")).toContain('"Inter"');
  });

  it("uses the Future AGI accent, with the same dark tokens for the system choice and the explicit one", () => {
    expect(light["--primary"]).toBe("#7857fc");
    expect(light["--primary-fill"]).toBe("#7857fc");
    expect(systemDark).toEqual(dark);
    expect(Object.keys(dark).sort()).toEqual(Object.keys(light).filter((name) => name !== "--radius" && name !== "--radius-lg").sort());
  });

  it("keeps filled buttons and body text readable (WCAG AA, 4.5:1) in both themes", () => {
    for (const theme of [light, dark]) {
      expect(contrast(theme["--on-primary"]!, theme["--primary-fill"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme["--text"]!, theme["--surface"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme["--text-2"]!, theme["--surface"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme["--muted"]!, theme["--bg"]!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps every status and text colour readable on every surface and soft tint (AA), in both themes", () => {
    const inks = ["--text", "--text-2", "--muted", "--primary-ink", "--info", "--success", "--warning", "--error"];
    const grounds = ["--bg", "--surface", "--surface-2", "--surface-3", "--primary-soft", "--info-soft", "--success-soft", "--warning-soft", "--error-soft"];
    for (const [name, theme] of [["light", light], ["dark", dark]] as const) {
      const low = inks.flatMap((ink) => grounds.map((ground) => [ink, ground, contrast(theme[ink]!, theme[ground]!)] as const)).filter(([, , ratio]) => ratio < 4.5);
      expect(low.map(([ink, ground, ratio]) => `${name} ${ink} on ${ground}: ${ratio.toFixed(2)}`)).toEqual([]);
    }
  });

  it("cycles system, light, dark", () => {
    expect(nextThemeChoice("system")).toBe("light");
    expect(nextThemeChoice("light")).toBe("dark");
    expect(nextThemeChoice("dark")).toBe("system");
  });
});
