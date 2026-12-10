/**
 * @module gates/_load-typescript
 *
 * The TypeScript compiler, for the gates that read code rather than pages (prose-identifiers,
 * deprecated-usage, safe-examples). `typescript` is a root devDependency (the options-table
 * generator and scripts/check-product-boundary.mjs use it too). It is resolved from this file, not
 * from the checked tree, so a gate's fixture tree needs no node_modules of its own.
 */

import { createRequire } from "node:module";

let loaded;

/** The `typescript` module, or null when it cannot be loaded (the gate then notes it and skips). */
export function loadTypescript() {
  if (loaded === undefined) {
    try {
      loaded = createRequire(import.meta.url)("typescript");
    } catch {
      loaded = null;
    }
  }
  return loaded;
}
