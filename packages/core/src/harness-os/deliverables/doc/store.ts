/**
 * @module harness-os/deliverables/doc/store
 *
 * The content-addressed document store: it binds document GENERATION (an injected spec generator) and
 * RENDERING (`./render.ts`) to the write-once {@link ArtifactFS}, so every document is a verifiable,
 * reproducible artifact.
 *
 * ## The provable identity
 *
 * A document's `docId` IS the sha256 artifact id of its canonical {@link DocSpec} bytes. Storing is: normalize
 * the spec → canonical JSON → `artifactFs.put` (returns `docId`) → render the HTML (pure) → `artifactFs.put`
 * the HTML too. Reading is purely content-addressed: `getSpec(docId)` reconstructs the ref from the id and
 * `ArtifactFS.get` RE-HASHES on read, so a tampered spec is rejected, not served. `getHtml` re-renders the
 * verified spec — a pure function, so the served HTML is a re-derivable, verifiable fact about the spec. The
 * generator is injected (never constructed here) so this module is model-agnostic + testable.
 */

import { createArtifactRef, type ArtifactRef } from "../../contracts/refs.js";
import { ArtifactFsError } from "../../artifact/errors.js";
import type { ArtifactFS } from "../../artifact/types.js";
import { DocError } from "./errors.js";
import { normalizeDocSpec } from "./normalize.js";
import { renderDocHtml } from "./render.js";
import type { DocGenerationInput, DocSpec } from "./types.js";

const DOC_ID_PATTERN = /^sha256-[0-9a-f]{64}$/;

/** The generator the store drives to turn an input brief into a spec (bound to the Gemini provider in prod). */
export type DocSpecGenerator = (input: DocGenerationInput, options?: { signal?: AbortSignal }) => Promise<DocSpec>;

/** Options for {@link createDocStore}. */
export interface DocStoreOptions {
  readonly artifactFs: ArtifactFS;
  readonly generateSpec: DocSpecGenerator;
}

/** A generated (or stored) document: its content-addressed identity plus refs to its spec + rendered HTML. */
export interface StoredDoc {
  /** The content-addressed id (== the spec artifact id, `sha256-<hash>`). Stable for identical spec bytes. */
  readonly docId: string;
  readonly spec: DocSpec;
  readonly title: string;
  readonly blockCount: number;
  /** The content-addressed ref to the canonical spec JSON. */
  readonly specRef: ArtifactRef;
  /** The content-addressed ref to the rendered, self-contained HTML document. */
  readonly htmlRef: ArtifactRef;
  /** Wall-clock creation time — RUN metadata, deliberately NOT part of the addressed spec (keeps ids stable). */
  readonly createdAt: string;
}

/** The document store surface. */
export interface DocStore {
  /** Generate a document from a brief, store its spec + rendered HTML, and return its content-addressed identity. */
  generate(input: DocGenerationInput, options?: { signal?: AbortSignal }): Promise<StoredDoc>;
  /** Store a caller-supplied / edited spec (normalized + re-addressed). The edit-in-place persistence path. */
  putSpec(spec: unknown): Promise<StoredDoc>;
  /** Fetch + integrity-verify the spec for a document id. */
  getSpec(docId: string): Promise<DocSpec>;
  /** Fetch the verified spec and re-render its HTML (pure, re-derivable). */
  getHtml(docId: string): Promise<string>;
  /** Whether a document's spec artifact exists. */
  has(docId: string): Promise<boolean>;
}

/** Create a {@link DocStore} over an {@link ArtifactFS} + an injected spec generator. */
export function createDocStore(options: DocStoreOptions): DocStore {
  const { artifactFs, generateSpec } = options;

  async function persist(spec: DocSpec, now: string): Promise<StoredDoc> {
    const canonical = canonicalizeSpec(spec);
    const html = renderDocHtml(spec);
    const specRef = await artifactFs.put(canonical, {
      kind: "json",
      mediaType: "application/json",
      label: spec.title,
      metadata: { protocol: spec.version, blockCount: spec.blocks.length, title: spec.title }
    });
    const htmlRef = await artifactFs.put(html, {
      kind: "file",
      mediaType: "text/html; charset=utf-8",
      label: `${spec.title} (document)`,
      // Provenance: the rendered artifact records the exact spec hash it was derived from.
      metadata: { docSpec: specRef.sha256 ?? specRef.id, blockCount: spec.blocks.length, title: spec.title }
    });
    return {
      docId: specRef.id,
      spec,
      title: spec.title,
      blockCount: spec.blocks.length,
      specRef,
      htmlRef,
      createdAt: now
    };
  }

  return {
    async generate(input, opts): Promise<StoredDoc> {
      const spec = await generateSpec(input, opts?.signal !== undefined ? { signal: opts.signal } : {});
      return persist(spec, new Date().toISOString());
    },

    async putSpec(spec): Promise<StoredDoc> {
      const normalized = normalizeDocSpec(spec);
      if (normalized.blocks.length === 0) {
        throw new DocError("invalid_spec", "A document must have at least one block.");
      }
      return persist(normalized, new Date().toISOString());
    },

    async getSpec(docId): Promise<DocSpec> {
      const ref = refForDocId(docId);
      let text: string;
      try {
        text = await artifactFs.getText(ref);
      } catch (error) {
        if (error instanceof ArtifactFsError && error.code === "not_found") {
          throw new DocError("not_found", `No document found for id ${docId}.`);
        }
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new DocError("invalid_spec", `Stored document ${docId} is not valid JSON.`);
      }
      // Re-normalize on read so a spec written by an older shape still renders (forward-compatible).
      return normalizeDocSpec(parsed);
    },

    async getHtml(docId): Promise<string> {
      const spec = await this.getSpec(docId);
      return renderDocHtml(spec);
    },

    async has(docId): Promise<boolean> {
      if (!DOC_ID_PATTERN.test(docId)) {
        return false;
      }
      return artifactFs.has(refForDocId(docId));
    }
  };
}

/** Canonical, deterministic serialization of a spec (2-space pretty JSON; normalize fixes field order).
 * Module-internal (deck already exports this name; avoid a package-barrel collision on declaration emit). */
function canonicalizeSpec(spec: DocSpec): string {
  return JSON.stringify(spec, null, 2);
}

/** Reconstruct the content-addressed spec ref from a document id, validating the id shape first. */
function refForDocId(docId: string): ArtifactRef {
  if (!DOC_ID_PATTERN.test(docId)) {
    throw new DocError("invalid_doc_id", `Not a valid document id: ${docId} (expected sha256-<64 hex>).`);
  }
  const hash = docId.slice("sha256-".length);
  return createArtifactRef({ id: docId, kind: "json", sha256: hash, contentType: "application/json" });
}
