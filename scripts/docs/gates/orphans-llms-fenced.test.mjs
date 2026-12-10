import assert from "node:assert/strict";
import test from "node:test";
import { BASE_URL } from "./_site.mjs";
import { indexGaps } from "./orphans.mjs";

const SLUG = "how-to/retry";
const SECTION = "llms-how-to.txt";
const MISSING = [{ code: "orphan-not-in-llms", key: "llms", message: `neither llms.txt nor a section index it links lists ${SLUG}.md` }];

const gaps = (sectionText) => {
  const files = { "llms.txt": `# Omega\n\n## How-to\n\n[How-to index](${SECTION})\n`, [SECTION]: sectionText };
  return indexGaps({ baseUrl: BASE_URL, more: [], file: (relative) => files[relative] ?? null })
    .of({ slug: SLUG })
    .filter((gap) => gap.code === "orphan-not-in-llms");
};

test("orphans: a page line inside a fenced block of a linked section index is an example, not a listing", () => {
  assert.deepEqual(gaps(`# How-to\n\n\`\`\`md\n- [Retry](${SLUG}.md): Use when a call fails. [how-to]\n\`\`\`\n`), MISSING);
});

test("orphans: the same line outside the fence is a listing", () => {
  assert.deepEqual(gaps(`# How-to\n\n- [Retry](${SLUG}.md): Use when a call fails. [how-to]\n`), []);
});
