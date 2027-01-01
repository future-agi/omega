/** The working rows as they are drawn: the words in their columns, the card on its surface, one star, at four widths and without colour. */
import stringWidth from "string-width";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { createRunTally, type RunTally } from "../run-status.js";
import { defaultTuiTheme, plainTuiTheme, type TuiTheme } from "../theme.js";
import { endWords } from "./EndRow.js";
import { RunStatus } from "./RunStatus.js";

const { render, cleanup } = createTrackedInkRenderer();
const open: RunTally[] = [];
afterEach(() => {
  cleanup();
  for (const tally of open.splice(0)) tally.dispose();
});
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function working(
  columns: number,
  rows: number,
  theme: TuiTheme = defaultTuiTheme,
  frames?: readonly string[],
) {
  const tally = createRunTally({ modelName: () => "Opus 5.6" });
  open.push(tally);
  const view = render(
    <RunStatus
      theme={theme}
      tally={tally}
      columns={columns}
      rows={rows}
      calm={false}
      motion="full"
      stepsKey
      escIsTaken={false}
      {...(frames === undefined ? {} : { frames })}
    />,
  );
  await pause(20);
  tally.asked("make it faster");
  tally.status({ busy: true, statusLabel: "thinking" });
  tally.step({ id: "a", name: "file_read", state: "running", detail: "src/checkout.js" });
  tally.step({
    id: "a",
    name: "file_read",
    state: "ok",
    detail: "src/checkout.js",
    output: "x",
    summary: "91 lines",
  });
  tally.message({ id: "a-seg-1", role: "assistant", text: "The mail goes out first. I test it." });
  tally.step({ id: "b", name: "shell", state: "running", detail: "npx playwright test" });
  tally.printing("b", [
    "Running 60 tests using 4 workers",
    "  ✓  26 [chromium] › pays with a card",
  ]);
  await pause(1_500);
  return {
    tally,
    lines: (): string[] => (view.lastFrame() ?? "").split("\n").map((line) => line.trimEnd()),
  };
}

describe("the rows above the input", () => {
  it.each([
    [200, 50],
    [100, 30],
    [60, 20],
    [40, 24],
  ])("%i columns, %i rows", async (columns, rows) => {
    const { lines } = await working(columns, rows);
    const all = lines();
    const words = all.map((line) => line.trim()).filter((line) => line !== "");
    expect(words[0]).toMatch(/^Read +src\/checkout\.js/u);
    expect(words.find((line) => /^Running .*26 of 60/u.test(line))).toMatch(
      columns >= 60 ? /npx playwright test +26 of 60 tests/u : /26 of 60/u,
    );
    expect(words.some((line) => line.startsWith("✓  26 [chromium]"))).toBe(true);
    // One star, before the column of the words, and how to stop it.
    expect(all.join("").match(/✦/gu)).toHaveLength(1);
    const live = all.find((line) => line.includes("✦"))!;
    expect(live).toMatch(/^ *✦ +Running npx.* · Esc stops$/u);
    // All words begin in one column.
    expect(live.indexOf("Running")).toBe(all.find((line) => line.includes("Read"))!.indexOf("Read"));
    for (const line of all) expect(stringWidth(line), line).toBeLessThanOrEqual(columns);
  });

  it("40 by 12 has the live row alone", async () => {
    const { lines } = await working(40, 12);
    expect(lines().filter((line) => line !== "")).toEqual([
      expect.stringMatching(/^✦ Running npx.* · Esc stops$/u),
    ]);
  });

  it.each([
    ["on its surface", defaultTuiTheme],
    ["where no surface can be drawn", plainTuiTheme],
  ])("an open card %s is as high as the program counts it", async (_name, theme) => {
    const { tally, lines } = await working(100, 30, theme);
    expect(tally.getSnapshot().rows.some(({ look }) => look === "now")).toBe(true);
    // One free row above the block; the last row can be empty.
    const drawn = lines();
    expect(drawn.length - 1).toBe(tally.getSnapshot().rows.length);
  });

  it("without colour the same words stand there, and nothing is reversed or framed", async () => {
    const { lines } = await working(100, 30, plainTuiTheme);
    const text = lines().join("\n");
    expect(text).toMatch(/Read +src\/checkout\.js +91 lines/u);
    expect(text).toMatch(/Running +npx playwright test +26 of 60 tests/u);
    expect(text).not.toMatch(/[│┌└─\u001b]/u);
  });

  it("the signs of /indicator take the place of the star", async () => {
    const { lines } = await working(100, 30, defaultTuiTheme, ["|", "/"]);
    expect(lines().join("\n")).not.toContain("✦");
    expect(lines().join("\n")).toMatch(/^ *[|\/] +Running npx/mu);
  });
});

describe("the row at the end", () => {
  const said = (line: string, isOpen = false) =>
    endWords(line, isOpen)
      .map(({ text, tone }) => (tone === undefined ? text : `<${tone} ${text}>`))
      .join("");
  it("colours only what failed and tests that passed", () => {
    expect(said("Changed cart.js in 2m 14s · 14 tests pass")).toBe(
      "Changed cart.js in 2m 14s · <good 14 tests pass>",
    );
    expect(said("Read cart.js and tax.js in 9s")).toBe("Read cart.js and tax.js in 9s");
    expect(said("npm run types failed: no such script", true)).toBe(
      "npm run types <bad failed>: no such script",
    );
    expect(said("Not finished: the same step came 34 times.", true)).toBe(
      "<bad Not finished>: the same step came 34 times.",
    );
  });
});
