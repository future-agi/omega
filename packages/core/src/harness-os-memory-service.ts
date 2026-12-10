/**
 * Phase 18 Managed Memory Service.
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/service/`, published as `@omega/memory/service`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/service";
