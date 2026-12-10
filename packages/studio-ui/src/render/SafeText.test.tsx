// Run values render as text: markup and `javascript:` strings come out as characters, never elements or links.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatBytes, SafeText, valueText } from "./SafeText.js";

describe("SafeText", () => {
  it("renders hostile strings as escaped text inside <pre>", () => {
    const payload = { question: "<img src=x onerror=\"window.__studioXss=1\">", link: "javascript:window.__studioXss=2" };
    const html = renderToStaticMarkup(<SafeText value={payload} />);
    expect(html.startsWith("<pre class=\"value\">")).toBe(true);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=");
    expect(html).not.toMatch(/<a\b/);
    expect(html).toContain("javascript:window.__studioXss=2");
  });

  it("shows strings as they are, JSON indented, nothing as a quiet line, and folds large values", () => {
    expect(valueText("plain")).toBe("plain");
    expect(valueText({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(renderToStaticMarkup(<SafeText value={undefined} empty="Nothing." />)).toContain("Nothing.");
    const large = renderToStaticMarkup(<SafeText value={"x".repeat(300 * 1024)} />);
    expect(large).toContain("Large value (300.0 KB)");
    expect(large).not.toContain("xxxx");
    expect(formatBytes(1_500_000)).toBe("1.4 MB");
  });
});
