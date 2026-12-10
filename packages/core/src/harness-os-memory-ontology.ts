/**
 * Memory ontology — the typed schema over the surface-form graph: declared entity types with
 * inspectable typing evidence, and relation types whose domain/range constraints demote an
 * unjustifiable claim to plain co-occurrence instead of asserting it. Re-export shim: the
 * implementation is decomposed under `./harness-os/memory-ontology/`.
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/ontology/`, published as `@omega/memory/ontology`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/ontology";
