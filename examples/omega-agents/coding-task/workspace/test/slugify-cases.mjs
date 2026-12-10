import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "../src/slugify.mjs";

test("joins words with single dashes", () => {
  assert.equal(slugify("Q3 2026 plan"), "q3-2026-plan");
});

test("drops punctuation at the ends", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
});

test("ignores surrounding spaces", () => {
  assert.equal(slugify("  Release notes "), "release-notes");
});
