// House-style dates: "11:04 AM" today, "Nov 20, 10:00 AM" earlier this year, the year added before that; a <time> with the full timestamp as its title.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { When, whenWords } from "./when-words.js";

const now = new Date(2026, 10, 28, 15, 0).getTime();

describe("whenWords", () => {
  it("says only the clock time today", () => {
    expect(whenWords(new Date(2026, 10, 28, 11, 4).getTime(), now)).toBe("11:04 AM");
  });
  it("says the month and day without the year earlier this year", () => {
    expect(whenWords(new Date(2026, 10, 20, 10, 0).getTime(), now)).toBe("Nov 20, 10:00 AM");
  });
  it("adds the year for another year", () => {
    expect(whenWords(new Date(2025, 10, 20, 10, 0).getTime(), now)).toBe("Nov 20, 2025, 10:00 AM");
  });
});

describe("When", () => {
  it("renders a time element with the ISO datetime and the full timestamp as its title", () => {
    const at = new Date(2026, 10, 28, 11, 4).toISOString();
    const html = renderToStaticMarkup(<When at={at} now={now} />);
    expect(html).toContain(`dateTime="${at}"`);
    expect(html).toContain(">11:04 AM</time>");
    expect(html).toMatch(/title="Nov 28, 2026, 11:04:00\s?AM"/u);
    expect(html).not.toContain(`>${at}<`);
  });
  it("shows the given text unchanged when it is no date", () => {
    expect(renderToStaticMarkup(<When at="some day" now={now} />)).toBe("<span>some day</span>");
  });
});
