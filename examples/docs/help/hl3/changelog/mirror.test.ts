// CHANGELOG.md at the repository root is the changelog's source. Until the site renders it in
// place of docs/public-docs/help/changelog.md, that page is a copy with links relative to help/.
// This test keeps the two identical apart from their link prefixes, and the dates newest first.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const ROOT_FILE = join(REPO, "CHANGELOG.md");
const PAGE_FILE = join(REPO, "docs/public-docs/help/changelog.md");

/** The page's links, rewritten to the repository-root form CHANGELOG.md uses. */
export function toRootLinks(page: string): string {
  return page.replace(/\]\((?!https?:|#)([^)\s]+)\)/g, (_match, target: string) => {
    if (target.startsWith("../")) return `](docs/public-docs/${target.slice(3)})`;
    return `](docs/public-docs/help/${target})`;
  });
}

test("the dated entries are newest first", () => {
  const dates = [...readFileSync(ROOT_FILE, "utf8").matchAll(/^## (\d{4}-\d{2}-\d{2})$/gm)];
  assert.ok(dates.length >= 3);
  const values = dates.map((match) => match[1]!);
  assert.deepEqual(values, [...values].sort().reverse());
});

test("help/changelog.md is CHANGELOG.md with page-relative links", { skip: !existsSync(PAGE_FILE) }, () => {
  const root = readFileSync(ROOT_FILE, "utf8");
  const page = readFileSync(PAGE_FILE, "utf8");
  assert.equal(toRootLinks(page), root);
});
