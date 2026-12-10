/**
 * The emitter tests alone:
 *
 *   node --test docs/public-docs/site/emit.test.mjs
 *
 * The tests live in tests/emit-*.test.mjs, where build.test.mjs (`pnpm docs:site-test`,
 * which CI runs) finds them with every other builder test. This file only runs those.
 */

import "./tests/emit-markdown.test.mjs";
import "./tests/emit-site.test.mjs";
