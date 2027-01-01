import { describe, expect, it } from "vitest";
import { extractFanOutTargets } from "./named-parts.js";
import { cleanCopiedSelection, stripDecorativeGutter } from "./tui/chat-selection.js";
import {
  extractToolImagePaths,
  extractUserImagePaths,
  isImageFilePath,
} from "./tui/inline-media.js";
import { renderMermaidDiagram } from "./tui/mermaid-render.js";

function elapsedMs(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

describe("P2-4: guaranteed O(n) linear time on 40,000-char adversarial inputs for all 5 fixed regex sites", () => {
  it("chat-selection.ts:117 stripDecorativeGutter and cleanCopiedSelection finish in < 50 ms on 40k spaces", () => {
    const evilBox = `│${" ".repeat(40_000)}`;
    const ms1 = elapsedMs(() => {
      expect(stripDecorativeGutter(evilBox)).toBe(" ".repeat(39_999));
    });
    expect(ms1).toBeLessThan(50);

    const ms2 = elapsedMs(() => {
      expect(cleanCopiedSelection(`${evilBox}\n│ hello │`)).toBe("hello");
    });
    expect(ms2).toBeLessThan(50);

    // Normal box frame still strips matching right border
    expect(stripDecorativeGutter("│ hello world   │  ")).toBe("hello world");
    expect(stripDecorativeGutter("│ hello│")).toBe("hello│");
  });

  it("named-parts.ts:444 cleanTargetCandidate trailing punctuation finishes in < 50 ms on 40k dots", () => {
    const evilDots = `audit ${".".repeat(40_000)}a, beta, gamma`;
    const ms = elapsedMs(() => {
      const out = extractFanOutTargets(evilDots);
      expect(Array.isArray(out)).toBe(true);
    });
    expect(ms).toBeLessThan(50);

    // Normal list extraction works
    expect(extractFanOutTargets("audit alpha, beta, and gamma")).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("named-parts.ts:480 extractFanOutTargets split finishes in < 50 ms on 40k spaces", () => {
    const evilSpaces1 = `${" ".repeat(40_000)},`;
    const evilSpaces2 = `a${" ".repeat(40_000)}, b`;
    const ms1 = elapsedMs(() => {
      expect(extractFanOutTargets(evilSpaces1)).toEqual([]);
    });
    const ms2 = elapsedMs(() => {
      expect(extractFanOutTargets(evilSpaces2)).toEqual([]);
    });
    expect(ms1).toBeLessThan(50);
    expect(ms2).toBeLessThan(50);

    // Normal `and` + comma splitting works
    expect(extractFanOutTargets("review auth, billing and notifications")).toEqual([
      "auth",
      "billing",
      "notifications",
    ]);
  });

  it("mermaid-render.ts:77 flowchart edge parser finishes in < 50 ms on 40k dashes/spaces", () => {
    const evilDashes = `flowchart TD\nA${"-".repeat(40_000)}`;
    const evilSpaces = `flowchart TD\nA${" ".repeat(40_000)}`;
    const evilRepeated = `flowchart TD\n${"A -- ".repeat(8_000)}`;

    expect(elapsedMs(() => renderMermaidDiagram(evilDashes, 80))).toBeLessThan(50);
    expect(elapsedMs(() => renderMermaidDiagram(evilSpaces, 80))).toBeLessThan(50);
    expect(elapsedMs(() => renderMermaidDiagram(evilRepeated, 80))).toBeLessThan(50);

    // Normal Mermaid flowchart syntax renders cleanly
    const rendered = renderMermaidDiagram(
      ["flowchart LR", "A[Start] -->|go| B[Mid]", "B -- next --> C[Done]", "C -.-> D[End]"],
      100,
    );
    expect(rendered).not.toBeNull();
    expect(rendered?.lines.join("\n")).toContain("Start");
    expect(rendered?.lines.join("\n")).toContain("Done");
  });

  it("inline-media.ts:28 image extractors finish in < 50 ms on 40k adversarial markdown/quotes", () => {
    const evilMarkdown = `${"![a](".repeat(8_000)}sample.png`;
    const evilQuotes = `${'"'.repeat(40_000)}sample.png`;
    const evilPunct = `a${".".repeat(40_000)}`;

    expect(
      elapsedMs(() => {
        extractToolImagePaths({
          name: "read",
          state: "ok",
          output: evilMarkdown,
        } as never);
      }),
    ).toBeLessThan(50);

    expect(
      elapsedMs(() => {
        extractUserImagePaths(evilQuotes);
      }),
    ).toBeLessThan(50);

    expect(
      elapsedMs(() => {
        expect(isImageFilePath(evilPunct)).toBe(false);
      }),
    ).toBeLessThan(50);

    // Normal image extraction still works
    const found = extractToolImagePaths({
      name: "read",
      state: "ok",
      output: 'Preview ![chart](charts/q4.png) and "screenshots/ui.webp"',
    } as never);
    expect(found.map((f) => f.display)).toEqual(["charts/q4.png", "screenshots/ui.webp"]);
  });
});
