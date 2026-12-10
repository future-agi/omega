// Fixture for src/memory-tombstones-transform-load.test.ts: a module-scope use of a Node builtin's named import that is
// written below the use. Native ESM and vitest's "ssr" transform hoist the import, so this loads there; vitest's "web"
// transform (environment jsdom) keeps the binding where the import is written, so this throws at load. Kept outside
// src/ on purpose (check:late-imports scans packages/*/src).
export const calls = new AsyncLocalStorage<object>();

import { AsyncLocalStorage } from "node:async_hooks";
