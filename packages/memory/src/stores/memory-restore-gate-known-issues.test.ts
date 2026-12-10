// The known issue "A restore screens only the records it changes" lists the fields a held record must match to be left
// unscreened. canonicalOwnData compares every own field of a record, importance included, so the list names it; the
// same paragraph states the one exemption a consolidation rollback has.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const KNOWN_ISSUES = fileURLToPath(new URL("../../../../docs/public-docs/help/known-issues.md", import.meta.url));

function restoreGateParagraph(): string {
  const text = readFileSync(KNOWN_ISSUES, "utf8");
  const start = text.indexOf("### A restore screens only the records it changes");
  expect(start, "the section exists").toBeGreaterThanOrEqual(0);
  const end = text.indexOf("\n### ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

describe("known issues: the restore gate's field list", () => {
  it("names importance among the persisted fields a held record must match", () => {
    const paragraph = restoreGateParagraph();
    const list = /identical in every persisted field \(([^)]*)\)/.exec(paragraph)?.[1] ?? "";
    expect(list.split(/,\s*|\s+and\s+/).map((field) => field.trim()), "importance is a persisted field the gate compares").toContain("importance");
  });

  it("states that a consolidation rollback restores only its own receipt's before-image", () => {
    const paragraph = restoreGateParagraph();
    expect(paragraph, "the rollback before-image rule is documented").toMatch(/rollback[^.]*before-image/i);
  });
});
