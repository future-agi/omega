/**
 * @module nav
 *
 * The sidebar, top to bottom; previous/next follows the same order. `build.mjs` re-exports it as
 * `NAV`. The layout is the Docs v2 information architecture (spec section 2): seven tabs, one
 * module each in this directory, every group carrying the `tab` it belongs to, and at most two
 * sidebar levels under a tab (a group, then one level of nested groups).
 *
 * An item is a slug, `{ page, title }` to relabel it (with `childAnchor`, see shell/_sidebar.mjs), a glob (`how-to/tools/*`: pages directly in
 * that directory, in natural order, that no other entry names), or a nested group `{ title, items }`.
 * A slug with no page is skipped with a warning and a page no entry matches lands under "More";
 * `tests/real-repo.test.mjs` fails on either, so a new page needs a place here. Most groups end
 * with a glob over their directory, so a page added there is placed before it is listed by name.
 *
 * These modules are data plus the helpers in `_lib.mjs`, with no other imports, so `build.mjs` can
 * import them statically (see "How discovery works" in README.md about Node 22 and top-level await).
 */
import { EXAMPLES } from "./examples.mjs";
import { GET_STARTED } from "./get-started.mjs";
import { GUIDES } from "./guides.mjs";
import { HELP } from "./help.mjs";
import { HOW_TO } from "./how-to.mjs";
import { INTEGRATIONS } from "./integrations.mjs";
import { REFERENCE } from "./reference.mjs";

export const NAV = [...GET_STARTED, ...GUIDES, ...HOW_TO, ...INTEGRATIONS, ...EXAMPLES, ...REFERENCE, ...HELP];
