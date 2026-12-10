/**
 * Memory rank fusion — the model that combines the retrieval legs: reciprocal-rank fusion (scale-free,
 * the default) and normalised linear fusion, both reporting per-leg rank and contribution. Re-export
 * shim: the implementation is decomposed under `./harness-os/memory-rank/`.
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/rank/`, published as `@omega/memory/rank`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/rank";
