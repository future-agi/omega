/**
 * Canonical memory event log + versioned memory translator (`omega-memory-event/v0`).
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/event-log/`, published as `@omega/memory/event-log`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/event-log";
