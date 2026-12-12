import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WORKFLOW_TOOL_JOURNAL_DOCS } from "./workflow-tool-journal-warning.js";

// GitHub-style heading anchors: lower case, punctuation dropped, spaces to hyphens.
const anchorOf = (heading: string): string => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-");

describe("the tool journal warning's docs link", () => {
  it("names a page that exists and a heading on it", () => {
    const [page, anchor] = WORKFLOW_TOOL_JOURNAL_DOCS.split("#") as [string, string];
    const localPage = page.startsWith("https://docs.futureagi.com/docs/omega/")
      ? `docs/public-docs/${page.slice("https://docs.futureagi.com/docs/omega/".length)}.md`
      : page;
    const text = readFileSync(new URL(`../../../${localPage}`, import.meta.url), "utf8");
    const anchors = text.split("\n").filter((line) => /^#{1,6} /.test(line)).map((line) => anchorOf(line.replace(/^#+ /, "")));
    expect(anchors).toContain(anchor);
    expect(text).toContain("OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT");
  });
});
