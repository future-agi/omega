/**
 * Bi-temporal memory: valid time (when a fact HELD IN THE WORLD) kept apart from transaction time
 * (when WE BELIEVED it), so a superseded fact is invalidated rather than destroyed and any recall
 * can be replayed as of a past instant. Also the home of contradiction-as-a-decision and of the
 * citation-driven decay that keeps ranking from becoming a popularity contest.
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/temporal/`, published as `@omega/memory/temporal`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/temporal";
