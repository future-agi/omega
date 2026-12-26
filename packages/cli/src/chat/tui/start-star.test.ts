import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { STAR_DATA, STAR_DRAWING } from "./start-star-data.js";
import { createStar, STAR_CELLS, STAR_RESTS_AT, type StarLook } from "./start-star.js";

const DARK: StarLook = {
  size: "large",
  ground: [28, 28, 28],
  isLight: false,
  signs: "sixths",
  colours: "all",
};
const bare = (row: string): string => row.replace(/\u001b\[[\d;]*m/gu, "");
const signsOf = (rows: readonly string[]): string =>
  [...new Set(rows.map(bare).join(""))].sort().join("");
const LOOKS: readonly StarLook[] = (["large", "small"] as const).flatMap((size) =>
  [true, false].flatMap((isLight) =>
    (["sixths", "quarters"] as const).flatMap((signs) =>
      [undefined, isLight ? ([255, 255, 255] as const) : ([0, 0, 0] as const)].map((ground) => ({
        size,
        isLight,
        signs,
        colours: "all" as const,
        ...(ground === undefined ? {} : { ground }),
      })),
    ),
  ),
);

describe("the star of the start", () => {
  it("fills exactly its place in every form, at every moment", () => {
    for (const look of LOOKS) {
      const star = createStar(look);
      for (const seconds of [0, 0.12, 0.7, 1.4, 2, 4, 99]) {
        const rows = star.at(seconds);
        expect(rows).toHaveLength(STAR_CELLS[look.size].rows);
        for (const row of rows) expect(stringWidth(row)).toBe(STAR_CELLS[look.size].columns);
      }
    }
  });

  it("comes to rest and stays there: the same rows, whatever was drawn before", () => {
    const moved = createStar(DARK);
    for (let seconds = 0; seconds < STAR_RESTS_AT; seconds += 0.066) moved.at(seconds);
    const rest = moved.at(STAR_RESTS_AT);
    expect(moved.at(STAR_RESTS_AT + 60)).toEqual(rest);
    expect(createStar(DARK).at(99)).toEqual(rest);
  });

  it("moves a spark once the star is there, and leaves most of the rows alone", () => {
    const star = createStar(DARK);
    let before = star.at(2);
    let changed = 0;
    for (let i = 1; i <= 30; i++) {
      const rows = star.at(2 + i * 0.066);
      const now = rows.filter((row, index) => row !== before[index]).length;
      expect(now).toBeLessThan(12);
      changed += now;
      before = rows;
    }
    expect(changed).toBeGreaterThan(60);
  });

  it("stands in no box: its corners are the terminal's own ground, and so is everything beside it where that is not known", () => {
    for (const look of LOOKS) {
      const rows = createStar(look).at(99);
      for (const row of [rows[0]!, rows.at(-1)!]) expect(row).not.toContain("\u001b[48;");
      for (const row of rows) expect(row).toMatch(/^(?:\u001b\[38;2;[\d;]+m)?[ \u2800-\u28ff]/u);
    }
    const unknown = createStar({
      size: "large",
      isLight: false,
      signs: "quarters",
      colours: "all",
    }).at(99);
    // Without the ground no glow: painted cells are cells that the star covers whole.
    expect(unknown.join("").split("\u001b[48;").length).toBeLessThan(200);
  });

  it("uses only signs that the terminal can show", () => {
    expect(signsOf(createStar({ ...DARK, signs: "quarters" }).at(99))).toMatch(
      /^[ \u2580-\u259f\u2800-\u28ff]+$/u,
    );
    expect(signsOf(createStar(DARK).at(99))).toMatch(
      /^[ \u2580-\u259f\u2800-\u28ff\u{1fb00}-\u{1fb3b}]+$/u,
    );
  });

  it("writes the fixed colours of a terminal with 256", () => {
    const text = createStar({ ...DARK, signs: "quarters", colours: "256" })
      .at(99)
      .join("");
    expect(text).toMatch(/\u001b\[38;5;\d+m/u);
    expect(text).not.toMatch(/\u001b\[[34]8;2;/u);
    for (const [, colour] of text.matchAll(/\u001b\[[34]8;5;(\d+)m/gu)) {
      expect(Number(colour)).toBeGreaterThanOrEqual(16);
      expect(Number(colour)).toBeLessThanOrEqual(255);
    }
  });

  it("ends every row in the terminal's own colours", () => {
    for (const row of createStar(DARK).at(99)) {
      let ink = false,
        paper = false;
      for (const [, code] of row.matchAll(/\u001b\[([\d;]+)m/gu)) {
        if (code!.startsWith("38")) ink = true;
        else if (code === "39") ink = false;
        if (code!.startsWith("48")) paper = true;
        else if (code === "49") paper = false;
      }
      expect([ink, paper]).toEqual([false, false]);
    }
  });

  it("has a line drawing of the same size for a terminal without colour, and stays small", () => {
    for (const size of ["large", "small"] as const) {
      expect(STAR_DRAWING[size]).toHaveLength(STAR_CELLS[size].rows);
      for (const row of STAR_DRAWING[size]) {
        expect(row).toMatch(/^[ \u2800-\u28ff]*$/u);
        expect(stringWidth(row)).toBeLessThanOrEqual(STAR_CELLS[size].columns);
      }
    }
    expect(JSON.stringify([STAR_DATA, STAR_DRAWING]).length).toBeLessThan(60_000);
  });
});
