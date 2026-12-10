// P3-2: escapeReleaseCommandForDisplay shows a recorded release command (project data, so a cloned repository may carry a planted one).
// Beyond C0, DEL and C1 it must also escape the zero-width and bidirectional formatting characters (U+200B-U+200F, U+202A-U+202E,
// U+2066-U+2069): a planted RLO or isolate can reorder what the terminal shows, and a zero-width character can hide text, so the line
// would not show the command that runs. Each is shown in the function's existing notation, \uXXXX with lowercase hex.
import { describe, expect, it } from "vitest";
import { escapeReleaseCommandForDisplay } from "./local-docker-release.js";

const codePoints: number[] = [
  ...Array.from({ length: 0x200f - 0x200b + 1 }, (_, i) => 0x200b + i),
  ...Array.from({ length: 0x202e - 0x202a + 1 }, (_, i) => 0x202a + i),
  ...Array.from({ length: 0x2069 - 0x2066 + 1 }, (_, i) => 0x2066 + i),
];

const notation = (cp: number): string => `\\u${cp.toString(16).padStart(4, "0")}`;
const label = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

describe("P3-2: escapeReleaseCommandForDisplay escapes bidi and zero-width characters", () => {
  it("covers exactly the 14 code points (5 + 5 + 4)", () => {
    expect(codePoints).toHaveLength(14);
  });

  for (const cp of codePoints) {
    it(`shows ${label(cp)} as ${notation(cp)}, never raw`, () => {
      const ch = String.fromCodePoint(cp);
      const shown = escapeReleaseCommandForDisplay(`echo a${ch}b`);
      expect(shown.includes(ch), `${label(cp)} appears raw in the displayed command`).toBe(false);
      expect(shown).toBe(`echo a${notation(cp)}b`);
    });
  }

  // One range at a time: escaped, each range stays under the 60-character cut.
  for (const [lo, hi] of [[0x200b, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]] as const) {
    it(`escapes the whole range ${label(lo)}-${label(hi)} in one command, none raw`, () => {
      const range = codePoints.filter((cp) => cp >= lo && cp <= hi);
      const shown = escapeReleaseCommandForDisplay(`x${range.map((cp) => String.fromCodePoint(cp)).join("")}y`);
      for (const cp of range) expect(shown.includes(String.fromCodePoint(cp)), label(cp)).toBe(false);
      expect(shown).toBe(`x${range.map(notation).join("")}y`);
    });
  }

  it("leaves plain ASCII and ordinary non-ASCII unchanged", () => {
    expect(escapeReleaseCommandForDisplay("pnpm db:migrate --to latest")).toBe("pnpm db:migrate --to latest");
    expect(escapeReleaseCommandForDisplay("echo café")).toBe("echo café");
    expect(escapeReleaseCommandForDisplay("echo 日本")).toBe("echo 日本");
    // Neighbours of the escaped ranges stay as they are.
    for (const cp of [0x200a, 0x2010]) {
      const ch = String.fromCodePoint(cp);
      expect(escapeReleaseCommandForDisplay(`a${ch}b`), label(cp)).toBe(`a${ch}b`);
    }
  });

  it("still escapes C0 controls as before", () => {
    expect(escapeReleaseCommandForDisplay("a\nb\u001bc")).toBe("a\\u000ab\\u001bc");
  });
});
