// Phase 12C.1 — Flagship Work Agent — citation -> archived-source binding.
//
// This is the single primitive the research category (the deep-research first-proof workflow, PRD §9.1)
// marks `requiresCitationBinding` and §5 names as the gap that makes "research verified" mean something:
// every load-bearing claim must resolve to a CAPTURED source, and the captured source IS a
// content-addressed artifact in the real ArtifactFS (not a URL that may 404 later). Binding is
// fail-closed — a claim with no source, a dangling citation marker, or a source whose content address is
// not archived is a typed refusal — and it exposes an executable reality-kernel oracle so the claim set
// faces quorum + refutation over sources that are content-addressed, never model opinion.
//
// It CONSUMES the artifact + reality public surfaces (ArtifactFS content-addressing, the oracle/check
// contract) and modifies neither.

import {
  createArtifactRef,
  type ArtifactRef,
  type ArtifactRefKind,
  type GroundTruthCheckInput,
  type GroundTruthOracleKind,
  type GroundTruthTrustTier
} from "../../harness-os-contracts.js";
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type {
  RealityOracleInput,
  RealityOracleRunContext,
  RealityOracleRunResult
} from "../reality/index.js";

/** Protocol tag stamped on every {@link CitationBindingResult} (versioned from day one). */
export const OMEGA_CITATION_BINDING_PROTOCOL = "omega-citation-binding/v1" as const;

/** A valid sha256 content address: 64 lowercase hex chars (mirrors the artifact store's own gate). */
const SHA256_HEX = /^[0-9a-f]{64}$/;
function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value.trim());
}

// ── Contract ────────────────────────────────────────────────────────────────────

/** One load-bearing claim in a research report, with the source ids it cites (its citation markers). */
export interface ReportClaim {
  readonly id: string;
  /** The claim text — the statement that must be supported by an archived source. */
  readonly text: string;
  /** Source ids this claim cites. An empty list is a claim with no evidence (a refusal). */
  readonly citations?: readonly string[];
}

/** A research report reduced to its load-bearing claims — the subject of citation binding. */
export interface ResearchReport {
  readonly claims: readonly ReportClaim[];
}

/**
 * A captured source. The archived snapshot IS a content-addressed artifact: `artifactHash` is the
 * ArtifactFS content address (sha256) of the stored snapshot bytes, resolved against a real store.
 * `excerptHash` optionally pins the exact passage that supports a claim.
 */
export interface CapturedSource {
  readonly id: string;
  readonly sourceUrl: string;
  readonly capturedAt: string;
  readonly artifactHash: string;
  readonly excerptHash?: string;
  /** Artifact ref kind used to build the ArtifactRef for verification (defaults to `"snapshot"`). */
  readonly artifactKind?: ArtifactRefKind;
}

/** Why a citation binding failed (fail-closed; each is receipted, never a silent pass). */
export type CitationRefusalCode =
  | "unsourced_claim" // a load-bearing claim cites no source
  | "dangling_citation" // a claim cites a source id absent from the source set
  | "source_not_archived"; // a cited source's content address is missing/corrupt/malformed in the store

/** One typed refusal produced while binding a report's citations. */
export interface CitationRefusal {
  readonly code: CitationRefusalCode;
  readonly claimId?: string;
  readonly sourceId?: string;
  readonly detail: string;
}

/** One claim bound to the cited sources that resolved to a verified, stored artifact. */
export interface ClaimBinding {
  readonly claimId: string;
  readonly resolvedSourceIds: readonly string[];
}

/**
 * The result of binding a report's citations to archived sources. Fail-closed and NEVER thrown for a
 * data problem (a missing artifact is a normal verification outcome, surfaced as a refusal). `ok` is true
 * iff there are zero refusals — i.e. every load-bearing claim resolved to at least one archived source.
 */
export interface CitationBindingResult {
  readonly protocol: typeof OMEGA_CITATION_BINDING_PROTOCOL;
  readonly ok: boolean;
  readonly bindings: readonly ClaimBinding[];
  readonly refusals: readonly CitationRefusal[];
  /** Sources present in the set that NO claim cited — surfaced honestly, NOT a refusal. */
  readonly unclaimedSources: readonly string[];
}

/** Structural-misuse error (construction strict; the binding itself is fail-closed-as-result). */
export type CitationBindingErrorCode = "invalid_report" | "invalid_source" | "invalid_store" | "invalid_oracle_config";

export class CitationBindingError extends Error {
  readonly code: CitationBindingErrorCode;
  readonly detail?: unknown;
  constructor(code: CitationBindingErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "CitationBindingError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** Narrowing guard for {@link CitationBindingError}. */
export function isCitationBindingError(value: unknown, code?: CitationBindingErrorCode): value is CitationBindingError {
  return value instanceof CitationBindingError && (code === undefined || value.code === code);
}

/** Build a real, content-addressed {@link ArtifactRef} for a captured source (for store verification). */
export function toArtifactRef(source: CapturedSource): ArtifactRef {
  return createArtifactRef({
    id: source.id,
    kind: source.artifactKind ?? "snapshot",
    sha256: source.artifactHash,
    uri: source.sourceUrl,
    createdAt: source.capturedAt
  });
}

// ── Binding ─────────────────────────────────────────────────────────────────────

/**
 * Bind a report's citations to archived sources, verifying each cited source's content address against a
 * real {@link ArtifactFS}. Fail-closed: an unsourced claim, a dangling citation marker, and a source whose
 * artifact is missing / corrupt / malformed are each a typed {@link CitationRefusal}. A source no claim
 * cited is surfaced under `unclaimedSources` (honest, not an error). Structural misuse (a non-object
 * report/source/store, a claim with no id/text, duplicate source ids) throws {@link CitationBindingError}.
 */
export async function bindCitations(
  report: ResearchReport,
  sources: readonly CapturedSource[],
  store: ArtifactFS
): Promise<CitationBindingResult> {
  if (report === null || typeof report !== "object" || !Array.isArray(report.claims)) {
    throw new CitationBindingError("invalid_report", "report must be an object with a claims array.");
  }
  if (!Array.isArray(sources)) {
    throw new CitationBindingError("invalid_source", "sources must be an array of captured sources.");
  }
  if (store === null || typeof store !== "object" || typeof store.verify !== "function") {
    throw new CitationBindingError("invalid_store", "store must be an ArtifactFS with a verify() method.");
  }

  const sourceById = new Map<string, CapturedSource>();
  for (const source of sources) {
    if (source === null || typeof source !== "object" || typeof source.id !== "string" || source.id.trim().length === 0) {
      throw new CitationBindingError("invalid_source", "every captured source needs a non-empty id.");
    }
    if (sourceById.has(source.id)) {
      throw new CitationBindingError("invalid_source", `duplicate source id: ${source.id}`, { id: source.id });
    }
    sourceById.set(source.id, source);
  }

  const refusals: CitationRefusal[] = [];
  const bindings: ClaimBinding[] = [];
  const cited = new Set<string>();
  // Verify each source at most once, then reuse the verdict across claims that cite it.
  const archivedCache = new Map<string, boolean>();

  for (const claim of report.claims) {
    if (claim === null || typeof claim !== "object" || typeof claim.id !== "string" || claim.id.trim().length === 0) {
      throw new CitationBindingError("invalid_report", "every claim needs a non-empty id.");
    }
    if (typeof claim.text !== "string" || claim.text.trim().length === 0) {
      throw new CitationBindingError("invalid_report", `claim "${claim.id}" needs non-empty text.`, { claimId: claim.id });
    }
    const citations = claim.citations ?? [];
    if (!Array.isArray(citations) || citations.some((c) => typeof c !== "string")) {
      throw new CitationBindingError("invalid_report", `claim "${claim.id}" citations must be an array of source ids.`, { claimId: claim.id });
    }
    if (citations.length === 0) {
      refusals.push({ code: "unsourced_claim", claimId: claim.id, detail: `claim "${claim.id}" cites no source.` });
      bindings.push({ claimId: claim.id, resolvedSourceIds: [] });
      continue;
    }

    const resolved: string[] = [];
    for (const sourceId of citations) {
      cited.add(sourceId);
      const source = sourceById.get(sourceId);
      if (source === undefined) {
        refusals.push({
          code: "dangling_citation",
          claimId: claim.id,
          sourceId,
          detail: `claim "${claim.id}" cites source "${sourceId}" which is not in the source set.`
        });
        continue;
      }
      const archived = await isArchived(source, store, archivedCache);
      if (!archived) {
        refusals.push({
          code: "source_not_archived",
          claimId: claim.id,
          sourceId,
          detail: `source "${sourceId}" content address ${source.artifactHash} is not archived in the store.`
        });
        continue;
      }
      resolved.push(sourceId);
    }
    bindings.push({ claimId: claim.id, resolvedSourceIds: resolved });
  }

  const unclaimedSources = [...sourceById.keys()].filter((id) => !cited.has(id));
  return {
    protocol: OMEGA_CITATION_BINDING_PROTOCOL,
    ok: refusals.length === 0,
    bindings,
    refusals,
    unclaimedSources
  };
}

/** Fail-closed archive check: a malformed content address is treated as not-archived (never throws). */
async function isArchived(source: CapturedSource, store: ArtifactFS, cache: Map<string, boolean>): Promise<boolean> {
  const cached = cache.get(source.id);
  if (cached !== undefined) return cached;
  // A malformed hash can never address a stored artifact — short-circuit before the store's own gate throws.
  let archived = false;
  if (isSha256Hex(source.artifactHash)) {
    try {
      archived = (await store.verify(toArtifactRef(source))).status === "verified";
    } catch {
      // A store that cannot answer cannot vouch for the source: refuse the citation, never crash the whole binding.
      archived = false;
    }
  }
  cache.set(source.id, archived);
  return archived;
}

// ── Reality-kernel oracle seam ───────────────────────────────────────────────────

/** Config for {@link createCitationOracle}. `reportOf`/`sourcesOf` derive the subject from the run context. */
export interface CitationOracleConfig {
  /** The real artifact store the sources are verified against. */
  readonly store: ArtifactFS;
  /** Derive the report under verification from the run context. Return `undefined` => a skipped check. */
  readonly reportOf: (ctx: RealityOracleRunContext) => ResearchReport | undefined;
  /** Derive the captured source set from the run context. */
  readonly sourcesOf: (ctx: RealityOracleRunContext) => readonly CapturedSource[] | undefined;
  readonly id?: string;
  /** Oracle kind. Default `"execution"` — resolving content addresses against the store is execution-grade. */
  readonly kind?: GroundTruthOracleKind;
  /** Trust tier. Default `"strong"` — a content-addressed, re-hashed match is a strong certificate. */
  readonly trustTier?: GroundTruthTrustTier;
}

/**
 * Author a reality-kernel oracle that PASSES iff every load-bearing claim in the report resolves to an
 * archived, content-addressed source. Returns a plain {@link RealityOracleInput} the caller registers on
 * a `RealityHarness` (`reality.register(...)`); it never mutates the reality module. This is what lets the
 * research contract run quorum + refutation over a claim set whose sources are content-addressed.
 */
export function createCitationOracle(config: CitationOracleConfig): RealityOracleInput {
  if (config === null || typeof config !== "object" || typeof config.store?.verify !== "function") {
    throw new CitationBindingError("invalid_store", "createCitationOracle needs a store with a verify() method.");
  }
  if (typeof config.reportOf !== "function" || typeof config.sourcesOf !== "function") {
    throw new CitationBindingError("invalid_oracle_config", "createCitationOracle needs reportOf + sourcesOf functions.");
  }
  const id = config.id?.trim() && config.id.trim().length > 0 ? config.id.trim() : "citation-oracle";
  const kind: GroundTruthOracleKind = config.kind ?? "execution";
  const trustTier: GroundTruthTrustTier = config.trustTier ?? "strong";

  return {
    id,
    kind,
    trustTier,
    independent: true,
    role: "verifier",
    run: async (ctx: RealityOracleRunContext): Promise<RealityOracleRunResult> => {
      const report = config.reportOf(ctx);
      const sources = config.sourcesOf(ctx);
      if (report === undefined || sources === undefined) {
        return {
          checks: [
            {
              id: `${id}:citations`,
              status: "skipped",
              assertions: ["no report/sources resolved for this subject"],
              oracleKind: kind,
              trustTier,
              summary: "citation oracle had nothing to bind"
            }
          ]
        };
      }
      const result = await bindCitations(report, sources, config.store);
      return citationRunResult(id, kind, trustTier, result);
    }
  };
}

/** Map a {@link CitationBindingResult} into the reality-kernel check/evidence shape a receipt expects. */
export function citationRunResult(
  id: string,
  kind: GroundTruthOracleKind,
  trustTier: GroundTruthTrustTier,
  result: CitationBindingResult
): RealityOracleRunResult {
  const resolvedRefs = result.bindings.flatMap((b) => b.resolvedSourceIds.map((s) => `source:${s}`));
  const summary = result.ok
    ? `all ${result.bindings.length} claim(s) resolve to archived sources`
    : `${result.refusals.length} citation refusal(s): ${result.refusals.map((r) => r.code).join(", ")}`;
  const check: GroundTruthCheckInput = {
    id: `${id}:citations`,
    status: result.ok ? "passed" : "failed",
    assertions: ["every load-bearing claim resolves to an archived, content-addressed source"],
    oracleKind: kind,
    trustTier,
    evidenceRefs: resolvedRefs,
    summary,
    metadata: {
      claimCount: result.bindings.length,
      refusals: result.refusals.map((r) => ({ code: r.code, claimId: r.claimId ?? null, sourceId: r.sourceId ?? null })),
      unclaimedSources: [...result.unclaimedSources]
    }
  };
  return { checks: [check], evidenceRefs: { [`${id}:sources`]: resolvedRefs } };
}
