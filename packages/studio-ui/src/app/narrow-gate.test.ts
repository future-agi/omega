// The phone-width query is a layout breakpoint only: no screen removes, refuses or words away an action because of it
// (owner order 11-19 "nothing off"). Server capabilities, not width, decide what Studio offers.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

describe("the phone-width query", () => {
  it("no screen removes an action on the phone-width query", () => {
    const files = (readdirSync(src, { recursive: true }) as string[])
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !/\.test-helpers\./.test(file) && !file.startsWith("testing/"));
    const offenders = files.filter((file) => {
      const text = readFileSync(path.join(src, file), "utf8");
      return /useMediaQuery\(\s*NARROW_QUERY\s*\)/.test(text) || text.includes("Studio is best on a larger screen") || text.includes("Running them needs a wider window");
    });
    expect(offenders).toEqual([]);
  });
});
