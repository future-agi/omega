// The run open in the conversations list is marked by more than colour: a visible mark and aria-current on its row.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OpenRunMark } from "./OpenRunMark.js";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const row = readFileSync(path.join(src, "threads/ThreadRow.tsx"), "utf8");
const css = readFileSync(path.join(src, "threads/threads.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("the open run's mark in the list", () => {
  it("is a shape the page draws, hidden from assistive tech (aria-current says it there), and nothing for a run not open", () => {
    const html = renderToStaticMarkup(<OpenRunMark open />);
    expect(html).toContain('data-testid="thread-run-open"');
    expect(html).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(<OpenRunMark open={false} />)).toBe("");
  });
  it("sits in the run's row beside aria-current, and the row is also set apart by weight and an edge, not tint alone", () => {
    expect(row).toMatch(/<OpenRunMark open=\{run\.id === currentRunId\} \/>/);
    expect(row).toMatch(/aria-current=\{run\.id === currentRunId \? "page" : undefined\}/);
    const rule = css.match(/\.thread-run\[aria-current="page"\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/font-weight:\s*600/);
    expect(rule).toMatch(/box-shadow:\s*inset 3px 0/);
  });
});
