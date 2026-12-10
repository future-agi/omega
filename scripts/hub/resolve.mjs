/**
 * Workspace resolution for Hub entries, alone: registers the resolve hook of
 * examples/docs/_shared/workspace-resolve.mjs so `@omega/*` packages the repository root does not link
 * resolve to their built `dist/` files. Both runner preloads import it: preload.mjs (keyless runs,
 * tests and recordings: plus the sign-in guard and the network guard) and live-preload.mjs (live runs:
 * plus the sign-in guard only, since a live run reaches the vendor on purpose).
 */

import * as nodeModule from "node:module";

// `module.registerHooks` runs the hook in-thread; `module.register` is kept for a Node without it.
if (typeof nodeModule.registerHooks === "function") {
  const { resolveSync } = await import("../../examples/docs/_shared/workspace-resolve.mjs");
  nodeModule.registerHooks({ resolve: resolveSync });
} else {
  nodeModule.register("../../examples/docs/_shared/workspace-resolve.mjs", import.meta.url);
}
