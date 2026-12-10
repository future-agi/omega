// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

// A consumer whose vitest runs a browser-like environment (the EE Console: environment jsdom, default pool, reaching
// @omega/memory through workspace links, which vite-node inlines) loads this package through vitest's "web" transform:
// vite's client pipeline, then ssrTransform. In the client pipeline, vite:import-analysis turns a named import of a Node
// builtin (resolved to `__vite-browser-external:node:...`) into
//   import __vite__cjsImportN from "/@id/__vite-browser-external:node:async_hooks"; const AsyncLocalStorage = __vite__cjsImportN["AsyncLocalStorage"]
// and ssrTransform then hoists only the `import` part: the `const` stays where the import was written. A module-scope use
// above a late builtin import so throws "Cannot access '<name>' before initialization" at load, while the same file loads
// in native ESM and under vitest's "ssr" transform (environment node, this package's default), which hoist every import.
describe("memory-tombstones under a web-mode (jsdom) vitest transform", () => {
  it("evaluates a late builtin import where it is written (the check is live)", async () => {
    await expect(import("../test-fixtures/late-builtin-import.js")).rejects.toThrow(
      "Cannot access 'AsyncLocalStorage' before initialization"
    );
  });

  // The chain the EE Console failed on: the package entry reaches internal/tenant-erasure-check.ts, whose line 2 imports
  // stores/memory-tombstones.ts. With the import below the module-scope use, this throws
  // "Cannot access 'AsyncLocalStorage' before initialization" at memory-tombstones.ts:2427 via tenant-erasure-check.ts:2.
  it("loads the package entry, internal/tenant-erasure-check.ts and stores/memory-tombstones.ts", async () => {
    const entry = await import("./index.js");
    expect(entry).toBeTypeOf("object");
    const check = await import("./internal/tenant-erasure-check.js");
    expect(typeof check.prepareTenantErasureCheck).toBe("function");
    const tombstones = await import("./stores/memory-tombstones.js");
    expect(typeof tombstones.runMemoryErasureCall).toBe("function");
  }, 60_000);
});
