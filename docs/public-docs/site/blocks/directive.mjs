/**
 * @module blocks/directive
 *
 * The directive comments of spec 4.1 (`<!-- tabs -->`, `<!-- page: … -->`, …), read by
 * one block ordered below `comment` (10), so it sees a directive before the comment
 * block would drop it. It takes a single block order however many directives exist.
 *
 * The directives themselves are a registry of their own: every module in
 * `blocks/directives/` (discovered by lib/discover.mjs, same rules as every registry)
 * exports a `directive`:
 *
 *   export const directive = {
 *     names: ["tabs", "tab"],   // directive names it reads; two modules may not share one
 *     read(ctx, parsed) { ... } // like block.read, for a line holding one of `names`
 *   };
 *
 * `parsed` is blocks/_directive.mjs's parseDirective(ctx.line). A comment whose name no
 * module claims is left to the comment block (dropped, as before). A `<!-- /name -->`
 * that reaches this block closes nothing (its opener would have consumed it), so it
 * fails the build instead of vanishing.
 */

import { assertUnique, discover } from "../lib/discover.mjs";
import { directiveError, parseDirective } from "./_directive.mjs";

const entries = await discover(new URL("./directives/", import.meta.url), "directive");
for (const { file, value } of entries) {
  if (!Array.isArray(value.names) || value.names.length === 0 || typeof value.read !== "function") {
    throw new Error(`${file}: directive needs names (a non-empty array) and read(ctx, parsed)`);
  }
}
assertUnique(entries, (directive) => directive.names, "directive name");

const byName = new Map(entries.flatMap(({ value }) => value.names.map((name) => [name, value])));

/** The directive names a module is registered for. */
export const DIRECTIVE_NAMES = [...byName.keys()];

export const block = {
  name: "directive",
  order: 7, // below comment (10); 5 is the example order the README and tests/discovery.test.mjs use
  read(ctx) {
    const parsed = parseDirective(ctx.line);
    if (!parsed || !byName.has(parsed.name)) return null;
    if (parsed.closing) {
      throw directiveError(ctx, `<!-- /${parsed.name} --> closes nothing: there is no open <!-- ${parsed.name} --> above it`);
    }
    return byName.get(parsed.name).read(ctx, parsed);
  }
};
