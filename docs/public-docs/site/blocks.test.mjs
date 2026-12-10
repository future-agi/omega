/**
 * The block tests alone:
 *
 *   node --test docs/public-docs/site/blocks.test.mjs
 *
 * The tests live in tests/blocks.test.mjs, where build.test.mjs (`pnpm docs:site-test`,
 * which CI runs) finds them with every other builder test. This file only runs those.
 */

import "./tests/blocks.test.mjs";
