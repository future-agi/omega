/**
 * Tests for the documentation site builder.
 *
 *   node --test docs/public-docs/site/build.test.mjs
 *
 * This file runs every `tests/*.test.mjs`, in file-name order, so a feature adds its
 * tests as a new file there instead of editing a shared one. Shared fixture helpers
 * live in `tests/_fixture.mjs`. CI runs this file as `pnpm docs:site-test`.
 */

import { readdirSync } from "node:fs";

const TESTS = new URL("./tests/", import.meta.url);
const files = readdirSync(TESTS)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
if (files.length === 0) throw new Error("no tests found in docs/public-docs/site/tests/");
for (const name of files) await import(new URL(name, TESTS).href);
