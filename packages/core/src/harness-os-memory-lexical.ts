/**
 * Memory lexical leg — Okapi BM25 whose corpus statistics (N, df, avgdl) are computed over the
 * caller's admitted set alone, so one tenant's data can never move another tenant's IDF. Re-export
 * shim: the implementation is decomposed under `./harness-os/memory-lexical/`.
 *
 * Re-export shim. Since phase A of the package extraction the implementation lives in the
 * `@omega/memory` package (`packages/memory/src/lexical/`, published as `@omega/memory/lexical`);
 * this file preserves the public import path and surface unchanged.
 */

export * from "@omega/memory/lexical";
