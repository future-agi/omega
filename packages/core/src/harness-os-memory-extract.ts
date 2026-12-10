/**
 * Memory extraction cascade — staged entity/relation extraction: surface → ontology typing and
 * conformance → deterministic entity resolution → optional, grounded, schema-validated model stage.
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/extract/`, published as `@omega/memory/extract`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/extract";
