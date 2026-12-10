/**
 * The client-side budget: at most 12 KB of JavaScript for the whole site, the sum of
 * the `assets/js/*.js` parts every page inlines (shell/_assets.mjs).
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { SCRIPT } from "../shell/index.mjs";
import { assetParts } from "../shell/_assets.mjs";

const BUDGET_BYTES = 12 * 1024;

test("the site's client JS stays within 12 KB", () => {
  const parts = assetParts("js");
  assert.ok(parts.length > 0, "no assets/js parts found");
  const bytes = Buffer.byteLength(SCRIPT, "utf8");
  const sizes = parts.map((part) => `${part.name} ${Buffer.byteLength(part.text, "utf8")}`).join(", ");
  assert.ok(bytes <= BUDGET_BYTES, `client JS is ${bytes} bytes, over the ${BUDGET_BYTES}-byte budget (${sizes})`);
});
