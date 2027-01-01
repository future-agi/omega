/**
 * All parts in all their states (states.test-helper.tsx), in four windows and in the six ways that terminals show colours: nothing is cut,
 * every word can be read, nothing is written beside the page, at most one row is marked, and what has the keys stands in one closed frame
 * where no surface can be drawn.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const savedForceColor = vi.hoisted(() => {
  // chalk looks once, when it is loaded, whether colours are wanted.
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});
const { forgetLook, lookIn, MODES, screenOf, screenOfText, tooFaint, WINDOWS, wordsOf } =
  await import("./screen.test-helper.js");
const { PARTS } = await import("./states.test-helper.js");
const { rolesOf } = await import("../../theme.js");
const { surfaceEdge, surfaceWidth } = await import("../../page.js");

beforeAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});
afterEach(forgetLook);

/** Cards that have the keys: these alone may have a frame. */
const HAS_KEYS = new Set(["list", "now", "page", "question", "box"]);

describe.each(Object.keys(PARTS))("%s", (part) => {
  it.each(WINDOWS)(
    "%i columns, %i rows: whole, to be read, inside the page, one mark at most",
    async (columns, rows) => {
      for (const mode of MODES) {
        const theme = lookIn(mode);
        const { plate, hasSurfaces } = rolesOf(theme);
        const [edge, end] = [surfaceEdge(columns), surfaceEdge(columns) + surfaceWidth(columns)];
        for (const { says, node, painted } of PARTS[part]!(theme, columns, rows)) {
          const where = `${part}, ${says}, ${mode}, ${columns} by ${rows}`;
          const screen =
            painted === undefined
              ? await screenOf(node, columns)
              : await screenOfText(painted, columns);
          const text = screen.map(wordsOf).join("\n");
          // Only the person's own words may end so: what waits in the box stands there in one row, and Up brings it back whole.
          if (!says.startsWith("a message waits")) expect(text, where).not.toContain("…");
          expect(tooFaint(screen), where).toEqual([]);
          for (const row of screen) {
            expect(wordsOf(row.slice(end)), `${where}: beside the page`).toBe("");
            expect(wordsOf(row.slice(0, edge)), `${where}: beside the page`).toBe("");
          }
          const marked = screen.filter((row) =>
            row.some(
              ({ sign, reversed, fill }) => sign === "❯" && (reversed || fill !== undefined),
            ),
          );
          expect(marked.length, `${where}: marked`).toBeLessThanOrEqual(1);
          if (!hasSurfaces) {
            expect(
              screen.flat().some(({ fill }) => fill !== undefined),
              `${where}: no fill`,
            ).toBe(false);
            const tops = text.split("\n").filter((row) => /^ *┌─+┐$/u.test(row));
            const bottoms = text.split("\n").filter((row) => /^ *└─+┘$/u.test(row));
            expect(bottoms.length, `${where}: closed`).toBe(tops.length);
            expect(tops.length, `${where}: one frame`).toBeLessThanOrEqual(1);
            // The message box is open at its sides everywhere: two hairlines, no frame.
            if (part === "box") expect(tops.length, `${where}: no frame`).toBe(0);
            else if (HAS_KEYS.has(part))
              expect(tops.length, `${where}: a frame round what has the keys`).toBe(1);
          } else if (!["box", "code", "table"].includes(part)) expect(text, `${where}: no line`).not.toMatch(/[│┌└]/u);
          if (hasSurfaces && plate !== undefined)
            for (const row of marked)
              expect(
                new Set(row.slice(edge, end).map(({ fill }) => fill)).size,
                `${where}: the mark goes from edge to edge`,
              ).toBe(1);
        }
      }
    },
    60_000,
  );
});
