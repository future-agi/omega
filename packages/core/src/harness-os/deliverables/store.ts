/**
 * @module harness-os/deliverables/store
 *
 * The content-addressed {@link DeliverableStore} — the framework's persistence heart. It binds the registered
 * {@link DeliverableGenerator}s to the write-once {@link ArtifactFS} so EVERY deliverable, of any kind, is a
 * verifiable, reproducible artifact rather than an opaque blob.
 *
 * ## The provable identity
 *
 * A deliverable's `id` IS the sha256 artifact id of the canonical `{kind, spec}` bytes. `create` is:
 * pick the generator (registry, else the injected fallback) → `generate` a `{title, spec}` (driving the
 * injected {@link GeminiPort}) → canonicalize `{kind, spec}` → `artifactFs.put` (returns the id) → `render`
 * the HTML (pure) → `artifactFs.put` the HTML too → record the non-addressed facts (title + run meta) in the
 * {@link DeliverableIndex}. `get` reconstructs the spec ref from the id and `ArtifactFS.get` RE-HASHES on read
 * (a tampered spec is rejected, not served), then re-renders — the render is a pure, re-derivable fact about
 * the verified spec. The generator + gemini + artifactFs + index are all INJECTED, so the store is
 * model-agnostic and hermetically testable with a stub generator + a temp ArtifactFS.
 */

import { createArtifactRef, type ArtifactRef } from "../contracts/refs.js";
import { ArtifactFsError } from "../artifact/errors.js";
import type { ArtifactFS } from "../artifact/types.js";
import { DeliverableError, isDeliverableError } from "./errors.js";
import {
  createInMemoryDeliverableIndex,
  type DeliverableIndex,
  type DeliverableIndexEntry,
  type DeliverableIndexFilter
} from "./index-store.js";
import type { DeliverableRegistry } from "./registry.js";
import {
  DELIVERABLE_DIFF_PROTOCOL_VERSION,
  DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
  DELIVERABLE_PROTOCOL_VERSION,
  isDeliverableKind,
  type DeliverableArtifact,
  type DeliverableComparison,
  type DeliverableDiffChange,
  type DeliverableDiffTruncationReason,
  type DeliverableDiffValue,
  type DeliverableExport,
  type DeliverableGenerator,
  type DeliverableKind,
  type DeliverableLineageEnvelope,
  type DeliverableVersionList,
  type DeliverableVersionSummary,
  type GeminiPort,
  type ImagePort,
  type VideoPort,
  type AudioPort
} from "./types.js";

/** The `sha256-<64 hex>` id shape shared by every content-addressed deliverable. */
const DELIVERABLE_ID_PATTERN = /^sha256-[0-9a-f]{64}$/;

/** Hard safety bounds shared by the direct store, HTTP route, SDK documentation, and UI. */
export const DELIVERABLE_VERSION_LIST_MAX = 50;
export const DELIVERABLE_LINEAGE_MAX_DEPTH = 256;
export const DELIVERABLE_COMPARE_MAX_CHANGES = 200;
export const DELIVERABLE_COMPARE_DEFAULT_CHANGES = 100;
export const DELIVERABLE_COMPARE_MAX_SPEC_BYTES = 1024 * 1024;
export const DELIVERABLE_COMPARE_MAX_OUTPUT_BYTES = 256 * 1024;
const DELIVERABLE_COMPARE_MAX_VALUE_BYTES = 1024;
const DELIVERABLE_COMPARE_MAX_NODES = 50_000;
const DELIVERABLE_COMPARE_MAX_DEPTH = 64;

/** Dependencies for {@link createDeliverableStore}. All injected — the store constructs nothing itself. */
export interface DeliverableStoreOptions {
  /** The content-addressed store the spec + rendered HTML are persisted into (reused, never forked). */
  readonly artifactFs: ArtifactFS;
  /** The generator table; the store reads a generator per request. */
  readonly registry: DeliverableRegistry;
  /** The house Gemini provider handed to every generator's `generate`. */
  readonly gemini: GeminiPort;
  /** OPTIONAL house image provider (Vertex Imagen) — handed to generators that need it (the DESIGN engine).
   *  Absent ⇒ an image engine degrades honestly (a concept spec without rendered images). */
  readonly image?: ImagePort;
  /** OPTIONAL house video provider (e.g. Veo) — the VIDEO engine's media port. Absent ⇒ storyboard-only. */
  readonly video?: VideoPort;
  /** OPTIONAL house audio provider (TTS/music) — the AUDIO engine's media port. Absent ⇒ script-only. */
  readonly audio?: AudioPort;
  /**
   * A generator used when the registry has none for the requested kind. The framework wires the passthrough
   * generator here so the pipe works for every kind from day one; a real engine replaces it by registering.
   * When absent AND the registry has no generator, `create`/`get` throw `unknown_kind`.
   */
  readonly fallback?: DeliverableGenerator;
  /** The lookup sidecar for title/meta + `list`. Defaults to an in-memory index (non-durable). */
  readonly index?: DeliverableIndex;
  /** Injectable clock for deterministic tests. Defaults to `() => new Date().toISOString()`. */
  readonly now?: () => string;
}

/** Request to create a deliverable. */
export interface DeliverableCreateRequest {
  readonly kind: DeliverableKind;
  /** The natural-language prompt the engine generates from. Optional ONLY when a pre-built `spec` is supplied. */
  readonly prompt?: string;
  /**
   * Hints of the engine. Every engine reads `source` (the person's own data in full: fill it whenever you have it, the
   * engine sees nothing else of a conversation) and `example: true` (made-up values are allowed and marked).
   */
  readonly options?: Record<string, unknown>;
  /** The chat/task this deliverable belongs to (recorded in meta; filters `list`). */
  readonly taskId?: string;
  /**
   * A pre-built spec to persist DIRECTLY (EDIT-IN-PLACE): when present, the store SKIPS generation and
   * content-addresses this exact `{kind, spec}` — the edited artifact becomes a NEW verifiable version (a new
   * content-hash id). The engine's pure `render` still runs over it. This is how an edited deck/sheet is saved.
   */
  readonly spec?: unknown;
  /** The title for a directly-persisted `spec` (defaults to the spec's own `title`, else a placeholder). */
  readonly title?: string;
  /** Existing trusted-owner version this exact edited spec descends from. Never folded into the content hash. */
  readonly parentId?: string;
}

export interface DeliverableVersionListOptions {
  /** Returned rows, current-to-root. Clamped by validation to 1..50; the full chain is still integrity-checked. */
  readonly limit?: number;
}

export interface DeliverableCompareRequest {
  readonly baseId: string;
  readonly targetId: string;
  /** Maximum structural changes returned (1..200). */
  readonly maxChanges?: number;
}

/** A compact list row (the index entry) — the SDK/frontend list contract. */
export type DeliverableSummary = DeliverableIndexEntry;

/** The content-addressed deliverable store surface. */
export interface DeliverableStore {
  /** Generate + store a deliverable; returns its content-addressed identity + spec + rendered HTML + meta. */
  create(request: DeliverableCreateRequest): Promise<DeliverableArtifact>;
  /** Fetch + integrity-verify a deliverable by id, re-rendering its HTML (pure). Throws `not_found`. */
  get(id: string, opts?: { theme?: "light" | "dark" }): Promise<DeliverableArtifact>;
  /** Export a deliverable to a downloadable format (engine export, else self-contained HTML fallback). */
  export(id: string, format?: string): Promise<DeliverableExport>;
  /** List stored deliverables (newest first), optionally filtered by task/kind. */
  list(filter?: DeliverableIndexFilter): Promise<readonly DeliverableSummary[]>;
  /** List one owner-only, fully validated current-to-root version chain. */
  versions(id: string, options?: DeliverableVersionListOptions): Promise<DeliverableVersionList>;
  /** Structurally compare two owner-only versions from the same lineage root. */
  compare(request: DeliverableCompareRequest): Promise<DeliverableComparison>;
  /** Whether a deliverable's spec artifact exists. */
  has(id: string): Promise<boolean>;
}

/** Create a {@link DeliverableStore} over an injected registry + ArtifactFS + Gemini port. */
export function createDeliverableStore(options: DeliverableStoreOptions): DeliverableStore {
  const { artifactFs, registry, gemini } = options;
  const image = options.image;
  const video = options.video;
  const audio = options.audio;
  const index = options.index ?? createInMemoryDeliverableIndex();
  const now = options.now ?? (() => new Date().toISOString());

  /** The generator for a kind: the registered one, else the injected fallback, else `unknown_kind`. */
  function generatorFor(kind: DeliverableKind): DeliverableGenerator {
    const registered = registry.get(kind);
    if (registered !== undefined) {
      return registered;
    }
    if (options.fallback !== undefined) {
      return options.fallback;
    }
    throw new DeliverableError("unknown_kind", `No deliverable generator is registered for kind "${kind}".`, { kind });
  }

  async function persist(
    kind: DeliverableKind,
    generator: DeliverableGenerator,
    title: string,
    spec: unknown,
    sourcePrompt: string,
    taskId: string | undefined,
    parentId: string | undefined
  ): Promise<DeliverableArtifact> {
    const parentChain =
      parentId === undefined ? undefined : await loadVersionChain(index, artifactFs, parentId);
    if (parentChain !== undefined) {
      if (parentChain.entries.length >= DELIVERABLE_LINEAGE_MAX_DEPTH) {
        throw new DeliverableError(
          "payload_too_large",
          `Deliverable lineage cannot exceed ${DELIVERABLE_LINEAGE_MAX_DEPTH} versions.`,
          { parentId, maxDepth: DELIVERABLE_LINEAGE_MAX_DEPTH }
        );
      }
      const parent = parentChain.entries[0]!;
      if (parent.kind !== kind) {
        throw new DeliverableError(
          "lineage_conflict",
          `A ${kind} deliverable cannot descend from a ${parent.kind} deliverable.`,
          { parentId, parentKind: parent.kind, requestedKind: kind }
        );
      }
      // A dangling/tampered parent index row is not sufficient authority to create a child.
      const parentSpec = await loadSpec(artifactFs, parentId!);
      if (parentSpec.kind !== kind) {
        throw new DeliverableError("lineage_conflict", `Parent ${parentId} does not match kind ${kind}.`, {
          parentId,
          parentKind: parentSpec.kind,
          requestedKind: kind
        });
      }
    }
    let canonical: string;
    try {
      canonical = canonicalizeDoc(kind, spec);
    } catch (error) {
      throw new DeliverableError(
        "invalid_request",
        `The ${kind} spec cannot be serialised to JSON: ${error instanceof Error ? error.message : String(error)}`,
        { kind }
      );
    }
    const html = safeRender(generator, spec);
    const specRef = await putOrTooLarge(artifactFs, canonical, kind, {
      kind: "json",
      mediaType: "application/json",
      label: title,
      metadata: { protocol: DELIVERABLE_PROTOCOL_VERSION, kind, title }
    });
    const htmlRef = await putOrTooLarge(artifactFs, html, kind, {
      kind: "file",
      mediaType: "text/html; charset=utf-8",
      label: `${title} (${kind})`,
      // Provenance: the rendered artifact records the exact spec hash it was derived from.
      metadata: { deliverableSpec: specRef.sha256 ?? specRef.id, kind, title }
    });
    const meta = {
      createdAt: now(),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(gemini.id !== undefined ? { model: gemini.id } : {}),
      sourcePrompt
    };
    if (parentId !== undefined && specRef.id === parentId) {
      // Saving unchanged bytes is a no-op. A self-edge would create a cycle and falsely claim a new version.
      const parent = parentChain!.entries[0]!;
      return { id: parent.id, kind, title: parent.title, spec, html, meta: parent.meta };
    }
    const lineage: DeliverableLineageEnvelope = parentChain === undefined
      ? { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: specRef.id }
      : {
          protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
          rootId: parentChain.rootId,
          parentId: parentId!
        };
    await index.put({
      id: specRef.id,
      kind,
      title,
      ...(specRef.sha256 !== undefined ? { specSha256: specRef.sha256 } : {}),
      ...(htmlRef.sha256 !== undefined ? { htmlSha256: htmlRef.sha256 } : {}),
      meta,
      lineage
    });
    return { id: specRef.id, kind, title, spec, html, meta };
  }

  return {
    async create(request): Promise<DeliverableArtifact> {
      if (!isDeliverableKind(request.kind)) {
        throw new DeliverableError("invalid_request", `Unknown deliverable kind: ${String(request.kind)}.`);
      }
      // EDIT-IN-PLACE: a pre-built `spec` is persisted DIRECTLY (no generation) → a new content-addressed
      // version. The engine is still required (its pure `render` runs over the edited spec).
      if (request.spec !== undefined) {
        const generator = generatorFor(request.kind);
        const title = normalizeTitle(request.title ?? deriveTitle(request.spec), request.kind);
        const sourcePrompt = typeof request.prompt === "string" && request.prompt.trim().length > 0 ? request.prompt.trim() : "(edited)";
        return persist(request.kind, generator, title, request.spec, sourcePrompt, request.taskId, request.parentId);
      }
      const prompt = typeof request.prompt === "string" ? request.prompt.trim() : "";
      if (prompt.length === 0) {
        throw new DeliverableError("invalid_request", "A non-empty `prompt` (or a pre-built `spec`) is required to create a deliverable.");
      }
      const generator = generatorFor(request.kind);
      let generated: { title: string; spec: unknown };
      try {
        generated = await generator.generate(
          { prompt, ...(request.options !== undefined ? { options: request.options } : {}) },
          { gemini, ...(image !== undefined ? { image } : {}), ...(video !== undefined ? { video } : {}), ...(audio !== undefined ? { audio } : {}) }
        );
      } catch (error) {
        if (isDeliverableError(error)) {
          throw error;
        }
        throw new DeliverableError(
          "generation_failed",
          `${request.kind} generation failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (
        generated === null ||
        typeof generated !== "object" ||
        typeof generated.title !== "string" ||
        generated.spec === undefined
      ) {
        throw new DeliverableError(
          "generation_failed",
          `${request.kind} generation returned no { title, spec }.`,
          { kind: request.kind }
        );
      }
      const title = normalizeTitle(generated.title, request.kind);
      if (request.parentId !== undefined) {
        throw new DeliverableError("invalid_request", "`parentId` is only valid when persisting an edited `spec`.");
      }
      return persist(request.kind, generator, title, generated.spec, prompt, request.taskId, undefined);
    },

    async get(id, opts): Promise<DeliverableArtifact> {
      const { kind, spec } = await loadSpec(artifactFs, id);
      const generator = generatorFor(kind);
      const html = safeRender(generator, spec, opts);
      const entry = await index.get(id);
      const title = entry?.title ?? normalizeTitle(deriveTitle(spec), kind);
      const meta = entry?.meta ?? { createdAt: "1970-01-01T00:00:00.000Z", sourcePrompt: "" };
      return { id, kind, title, spec, html, meta };
    },

    async export(id, format): Promise<DeliverableExport> {
      const { kind, spec } = await loadSpec(artifactFs, id);
      const generator = generatorFor(kind);
      const fmt = (format ?? "html").toLowerCase();
      if (generator.export !== undefined && fmt !== "html") {
        try {
          return await generator.export(spec, fmt);
        } catch (error) {
          throw new DeliverableError(
            "unsupported_format",
            `${kind} export to "${fmt}" failed: ${error instanceof Error ? error.message : String(error)}`,
            { kind, format: fmt }
          );
        }
      }
      // HTML fallback: every deliverable renders to a self-contained, downloadable HTML document.
      const entry = await index.get(id);
      const title = entry?.title ?? normalizeTitle(deriveTitle(spec), kind);
      const html = safeRender(generator, spec);
      return {
        bytes: new TextEncoder().encode(html),
        mime: "text/html; charset=utf-8",
        filename: `${slugify(title) || kind}.html`
      };
    },

    async list(filter): Promise<readonly DeliverableSummary[]> {
      return index.list(filter);
    },

    async versions(id, versionOptions = {}): Promise<DeliverableVersionList> {
      const limit = versionOptions.limit ?? DELIVERABLE_VERSION_LIST_MAX;
      if (!Number.isInteger(limit) || limit < 1 || limit > DELIVERABLE_VERSION_LIST_MAX) {
        throw new DeliverableError(
          "invalid_request",
          `Version list limit must be an integer between 1 and ${DELIVERABLE_VERSION_LIST_MAX}.`,
          { limit }
        );
      }
      // Validate the requested member first, then resolve the exact owner's durable current head. This lets a
      // conversation that still references the root recover later saved children after a daemon/browser restart.
      const requestedChain = await loadVersionChain(index, artifactFs, id);
      const head = await index.getOwnedLineageHead(id);
      if (head === undefined) {
        throw new DeliverableError("not_found", `No deliverable found for id ${id}.`, { id });
      }
      const chain = head.id === id ? requestedChain : await loadVersionChain(index, artifactFs, head.id);
      if (chain.rootId !== requestedChain.rootId) {
        throw invalidLineage(id, "resolved head crosses lineage roots");
      }
      const total = chain.entries.length;
      const versions = chain.entries.slice(0, limit).map((entry, currentIndex) =>
        projectVersion(entry, chain.lineages[currentIndex]!, total - currentIndex)
      );
      return {
        protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
        rootId: chain.rootId,
        currentId: head.id,
        total,
        limit,
        truncated: total > limit,
        versions
      };
    },

    async compare(request): Promise<DeliverableComparison> {
      const maxChanges = request.maxChanges ?? DELIVERABLE_COMPARE_DEFAULT_CHANGES;
      if (!Number.isInteger(maxChanges) || maxChanges < 1 || maxChanges > DELIVERABLE_COMPARE_MAX_CHANGES) {
        throw new DeliverableError(
          "invalid_request",
          `Compare maxChanges must be an integer between 1 and ${DELIVERABLE_COMPARE_MAX_CHANGES}.`,
          { maxChanges }
        );
      }
      const [baseChain, targetChain] = await Promise.all([
        loadVersionChain(index, artifactFs, request.baseId),
        loadVersionChain(index, artifactFs, request.targetId)
      ]);
      const baseEntry = baseChain.entries[0]!;
      const targetEntry = targetChain.entries[0]!;
      if (baseChain.rootId !== targetChain.rootId || baseEntry.kind !== targetEntry.kind) {
        throw new DeliverableError(
          "lineage_conflict",
          "Only versions from the same deliverable lineage can be compared.",
          { baseId: request.baseId, targetId: request.targetId }
        );
      }
      const base = {
        id: baseEntry.id,
        kind: baseEntry.kind,
        title: baseEntry.title.slice(0, 200),
        rootId: baseChain.rootId
      };
      const target = {
        id: targetEntry.id,
        kind: targetEntry.kind,
        title: targetEntry.title.slice(0, 200),
        rootId: targetChain.rootId
      };
      if (request.baseId === request.targetId) {
        return {
          protocol: DELIVERABLE_DIFF_PROTOCOL_VERSION,
          base,
          target,
          equal: true,
          changes: [],
          truncated: false,
          truncationReasons: []
        };
      }
      const [baseDoc, targetDoc] = await Promise.all([
        loadSpec(artifactFs, request.baseId, DELIVERABLE_COMPARE_MAX_SPEC_BYTES),
        loadSpec(artifactFs, request.targetId, DELIVERABLE_COMPARE_MAX_SPEC_BYTES)
      ]);
      const diff = structuralDiff(
        baseDoc.spec,
        targetDoc.spec,
        maxChanges,
        comparisonChangeBudget(base, target)
      );
      return {
        protocol: DELIVERABLE_DIFF_PROTOCOL_VERSION,
        base,
        target,
        equal: diff.changes.length === 0 && !diff.truncated,
        changes: diff.changes,
        truncated: diff.truncated,
        truncationReasons: diff.truncationReasons
      };
    },

    async has(id): Promise<boolean> {
      if (!DELIVERABLE_ID_PATTERN.test(id)) {
        return false;
      }
      return artifactFs.has(refForId(id));
    }
  };
}

/**
 * Canonical, order-independent serialization of the addressed `{kind, spec}` document. Sorting object keys
 * makes the content-address depend on the CONTENT, not on key insertion order — a stronger reproducibility
 * guarantee (two runs that build the same spec with keys in a different order still hash identically).
 */
export function canonicalizeDoc(kind: DeliverableKind, spec: unknown): string {
  return stableStringify({ kind, spec });
}

/** Deterministic JSON: recursively sort object keys; arrays keep order; 2-space pretty-print. */
function stableStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value), null, 2);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortDeep(record[key]);
    }
    return sorted;
  }
  return value;
}

interface LoadedVersionChain {
  readonly rootId: string;
  readonly entries: readonly DeliverableIndexEntry[];
  readonly lineages: readonly DeliverableLineageEnvelope[];
}

/** Resolve and validate an exact-owner parent chain before exposing any version row. */
async function loadVersionChain(
  index: DeliverableIndex,
  artifactFs: ArtifactFS,
  requestedId: string
): Promise<LoadedVersionChain> {
  refForId(requestedId);
  const entries: DeliverableIndexEntry[] = [];
  const lineages: DeliverableLineageEnvelope[] = [];
  const seen = new Set<string>();
  let currentId = requestedId;
  let rootId: string | undefined;
  let kind: DeliverableKind | undefined;

  for (let depth = 0; depth < DELIVERABLE_LINEAGE_MAX_DEPTH; depth += 1) {
    if (seen.has(currentId)) {
      throw invalidLineage(requestedId, "cycle detected");
    }
    seen.add(currentId);
    const entry = await index.getOwned(currentId);
    if (entry === undefined || !(await artifactFs.has(refForId(currentId)))) {
      // A child with an unknown or foreign ancestor is itself non-enumerable.
      throw new DeliverableError("not_found", `No deliverable found for id ${requestedId}.`, {
        id: requestedId
      });
    }
    const lineage = entry.lineage ?? {
      protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
      rootId: entry.id
    };
    validateLineageNode(entry, lineage, requestedId);
    rootId ??= lineage.rootId;
    kind ??= entry.kind;
    if (lineage.rootId !== rootId) {
      throw invalidLineage(requestedId, "cross-root edge detected");
    }
    if (entry.kind !== kind) {
      throw invalidLineage(requestedId, "cross-kind edge detected");
    }
    entries.push(entry);
    lineages.push(lineage);

    if (entry.id === rootId) {
      return { rootId, entries, lineages };
    }
    currentId = lineage.parentId!;
  }
  throw invalidLineage(requestedId, `depth exceeds ${DELIVERABLE_LINEAGE_MAX_DEPTH}`);
}

function validateLineageNode(
  entry: DeliverableIndexEntry,
  lineage: DeliverableLineageEnvelope,
  requestedId: string
): void {
  if (
    lineage.protocol !== DELIVERABLE_LINEAGE_PROTOCOL_VERSION ||
    !DELIVERABLE_ID_PATTERN.test(lineage.rootId) ||
    (lineage.parentId !== undefined && !DELIVERABLE_ID_PATTERN.test(lineage.parentId)) ||
    (entry.id === lineage.rootId && lineage.parentId !== undefined) ||
    (entry.id !== lineage.rootId && lineage.parentId === undefined) ||
    lineage.parentId === entry.id
  ) {
    throw invalidLineage(requestedId, `malformed envelope at ${entry.id}`);
  }
}

function invalidLineage(id: string, reason: string): DeliverableError {
  return new DeliverableError("invalid_lineage", `Deliverable lineage for ${id} is invalid: ${reason}.`, {
    id,
    reason
  });
}

function projectVersion(
  entry: DeliverableIndexEntry,
  lineage: DeliverableLineageEnvelope,
  ordinal: number
): DeliverableVersionSummary {
  return {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    meta: entry.meta,
    lineage,
    ordinal
  };
}

/** Load + integrity-verify a stored `{kind, spec}` document by id, optionally with a hard byte bound. */
async function loadSpec(
  artifactFs: ArtifactFS,
  id: string,
  maxBytes?: number
): Promise<{ kind: DeliverableKind; spec: unknown }> {
  const ref = refForId(id);
  let text: string;
  try {
    if (maxBytes === undefined) {
      text = await artifactFs.getText(ref);
    } else {
      const bytes = artifactFs.getBounded !== undefined
        ? await artifactFs.getBounded(ref, maxBytes)
        : await artifactFs.get(ref);
      if (bytes.byteLength > maxBytes) {
        throw new DeliverableError(
          "payload_too_large",
          `Deliverable ${id} exceeds the ${maxBytes}-byte comparison limit.`,
          { id, maxBytes }
        );
      }
      text = new TextDecoder().decode(bytes);
    }
  } catch (error) {
    if (error instanceof DeliverableError) {
      throw error;
    }
    if (error instanceof ArtifactFsError && error.code === "not_found") {
      throw new DeliverableError("not_found", `No deliverable found for id ${id}.`, { id });
    }
    if (error instanceof ArtifactFsError && error.code === "content_too_large") {
      throw new DeliverableError(
        "payload_too_large",
        maxBytes === undefined
          ? `Deliverable ${id} exceeds the artifact store's read limit.`
          : `Deliverable ${id} exceeds the ${maxBytes}-byte comparison limit.`,
        { id, ...(maxBytes !== undefined ? { maxBytes } : {}) }
      );
    }
    if (error instanceof ArtifactFsError && error.code === "integrity_failed") {
      throw new DeliverableError("integrity_failed", `Stored deliverable ${id} failed its integrity check and was not served.`, { id });
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DeliverableError("invalid_request", `Stored deliverable ${id} is not valid JSON.`, { id });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DeliverableError("invalid_request", `Stored deliverable ${id} is not a { kind, spec } document.`, { id });
  }
  const doc = parsed as { kind?: unknown; spec?: unknown };
  if (!isDeliverableKind(doc.kind)) {
    throw new DeliverableError("invalid_request", `Stored deliverable ${id} has an unknown kind.`, { id });
  }
  return { kind: doc.kind, spec: doc.spec };
}

interface StructuralDiffResult {
  readonly changes: readonly DeliverableDiffChange[];
  readonly truncated: boolean;
  readonly truncationReasons: readonly DeliverableDiffTruncationReason[];
}

interface DiffContext {
  readonly maxChanges: number;
  readonly changes: DeliverableDiffChange[];
  readonly reasons: Set<DeliverableDiffTruncationReason>;
  nodes: number;
  remainingBytes: number;
  stopped: boolean;
}

/** Bounded recursive object/array comparison with JSON Pointer paths. */
function structuralDiff(
  base: unknown,
  target: unknown,
  maxChanges: number,
  outputBudget: number
): StructuralDiffResult {
  const context: DiffContext = {
    maxChanges,
    changes: [],
    reasons: new Set(),
    nodes: 0,
    remainingBytes: outputBudget,
    stopped: false
  };
  walkDiff(base, target, "", 0, context);
  return {
    changes: context.changes,
    truncated: context.reasons.size > 0,
    truncationReasons: [...context.reasons]
  };
}

function walkDiff(base: unknown, target: unknown, pointer: string, depth: number, context: DiffContext): void {
  if (context.stopped || Object.is(base, target)) {
    return;
  }
  context.nodes += 1;
  if (context.nodes > DELIVERABLE_COMPARE_MAX_NODES) {
    if (!jsonEqual(base, target)) {
      context.reasons.add("max_nodes");
      addDiffChange("replace", pointer, base, target, context);
      context.stopped = true;
    }
    return;
  }
  const baseType = diffType(base);
  const targetType = diffType(target);
  if (baseType !== targetType || baseType === "null" || baseType === "boolean" || baseType === "number" || baseType === "string") {
    addDiffChange("replace", pointer, base, target, context);
    return;
  }
  if (depth >= DELIVERABLE_COMPARE_MAX_DEPTH) {
    if (!jsonEqual(base, target)) {
      addDiffChange("replace", pointer, base, target, context);
    }
    return;
  }
  if (baseType === "array" && targetType === "array") {
    const before = base as readonly unknown[];
    const after = target as readonly unknown[];
    const common = Math.min(before.length, after.length);
    for (let index = 0; index < common && !context.stopped; index += 1) {
      walkDiff(before[index], after[index], pointerChild(pointer, String(index)), depth + 1, context);
    }
    for (let index = common; index < before.length && !context.stopped; index += 1) {
      addDiffChange("remove", pointerChild(pointer, String(index)), before[index], undefined, context);
    }
    for (let index = common; index < after.length && !context.stopped; index += 1) {
      addDiffChange("add", pointerChild(pointer, String(index)), undefined, after[index], context);
    }
    return;
  }
  const before = base as Record<string, unknown>;
  const after = target as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  for (const key of keys) {
    if (context.stopped) break;
    const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
    const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
    const path = pointerChild(pointer, key);
    if (!hasBefore) {
      addDiffChange("add", path, undefined, after[key], context);
    } else if (!hasAfter) {
      addDiffChange("remove", path, before[key], undefined, context);
    } else {
      walkDiff(before[key], after[key], path, depth + 1, context);
    }
  }
}

function addDiffChange(
  operation: DeliverableDiffChange["operation"],
  path: string,
  before: unknown,
  after: unknown,
  context: DiffContext
): void {
  if (context.changes.length >= context.maxChanges) {
    context.reasons.add("max_changes");
    context.stopped = true;
    return;
  }
  const beforePreview = operation === "add" ? undefined : diffPreview(before);
  const afterPreview = operation === "remove" ? undefined : diffPreview(after);
  let change: DeliverableDiffChange = {
    operation,
    path,
    ...(beforePreview !== undefined ? { before: beforePreview } : {}),
    ...(afterPreview !== undefined ? { after: afterPreview } : {})
  };
  let size = jsonByteLength(change) + (context.changes.length > 0 ? 1 : 0);
  if (size > context.remainingBytes) {
    context.reasons.add("max_payload");
    change = {
      operation,
      path,
      ...(beforePreview !== undefined ? { before: withoutDiffValue(beforePreview) } : {}),
      ...(afterPreview !== undefined ? { after: withoutDiffValue(afterPreview) } : {})
    };
    size = jsonByteLength(change) + (context.changes.length > 0 ? 1 : 0);
  }
  if (size > context.remainingBytes) {
    context.reasons.add("max_payload");
    context.stopped = true;
    return;
  }
  if (beforePreview?.truncated === true || afterPreview?.truncated === true) {
    context.reasons.add("max_payload");
  }
  context.remainingBytes -= size;
  context.changes.push(change);
}

function diffPreview(value: unknown): DeliverableDiffValue {
  const serialized = JSON.stringify(value);
  const sizeBytes = new TextEncoder().encode(serialized ?? "null").byteLength;
  const truncated = sizeBytes > DELIVERABLE_COMPARE_MAX_VALUE_BYTES;
  return {
    type: diffType(value),
    sizeBytes,
    truncated,
    ...(!truncated ? { value } : {})
  };
}

function withoutDiffValue(value: DeliverableDiffValue): DeliverableDiffValue {
  return { type: value.type, sizeBytes: value.sizeBytes, truncated: true };
}

function diffType(value: unknown): DeliverableDiffValue["type"] {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  return "string";
}

function pointerChild(pointer: string, key: string): string {
  return `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function comparisonChangeBudget(
  base: DeliverableComparison["base"],
  target: DeliverableComparison["target"]
): number {
  // Reserve the exact fixed envelope and the worst-case reason list. Replacing `changes: []` with serialized
  // change rows then costs each row's bytes plus one comma after the first, which addDiffChange tracks.
  const envelopeBytes = jsonByteLength({
    protocol: DELIVERABLE_DIFF_PROTOCOL_VERSION,
    base,
    target,
    equal: false,
    changes: [],
    truncated: false,
    truncationReasons: ["max_changes", "max_nodes", "max_payload"]
  });
  return Math.max(0, DELIVERABLE_COMPARE_MAX_OUTPUT_BYTES - envelopeBytes);
}

/** Reconstruct the content-addressed spec ref from a deliverable id, validating the id shape first. */
function refForId(id: string): ArtifactRef {
  if (!DELIVERABLE_ID_PATTERN.test(id)) {
    throw new DeliverableError("invalid_request", `Not a valid deliverable id: ${id} (expected sha256-<64 hex>).`, { id });
  }
  const hash = id.slice("sha256-".length);
  return createArtifactRef({ id, kind: "json", sha256: hash, contentType: "application/json" });
}

/** `artifactFs.put`, mapping the store's byte cap to the deliverable `payload_too_large` code. */
async function putOrTooLarge(
  artifactFs: ArtifactFS,
  content: string,
  kind: DeliverableKind,
  options: Parameters<ArtifactFS["put"]>[1]
): Promise<ArtifactRef> {
  try {
    return await artifactFs.put(content, options);
  } catch (error) {
    if (error instanceof ArtifactFsError && error.code === "content_too_large") {
      throw new DeliverableError("payload_too_large", `The ${kind} deliverable is larger than the artifact store allows.`, { kind });
    }
    throw error;
  }
}

/** Render, wrapping any engine render failure as `generation_failed` (never a raw crash to the caller). */
function safeRender(generator: DeliverableGenerator, spec: unknown, opts?: { theme?: "light" | "dark" }): string {
  try {
    return generator.render(spec, opts);
  } catch (error) {
    throw new DeliverableError(
      "generation_failed",
      `${generator.kind} render failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** Best-effort title from a spec when the index is unavailable (a `spec.title` string, else a placeholder). */
function deriveTitle(spec: unknown): string {
  if (spec !== null && typeof spec === "object" && typeof (spec as { title?: unknown }).title === "string") {
    return (spec as { title: string }).title;
  }
  return "";
}

/** Clamp a title to a sane, non-empty string; fall back to the kind label. */
function normalizeTitle(title: string, kind: DeliverableKind): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    return `Untitled ${kind}`;
  }
  return trimmed.slice(0, 200);
}

/** A filesystem-safe slug for an export filename. */
function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
