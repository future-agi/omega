import { createHash } from "node:crypto";

/**
 * A task-level contract for historical resources whose current representation can change.
 *
 * This module deliberately knows nothing about a benchmark, source, or expected answer. The
 * parser identifies the temporal semantics in ordinary task wording; the host then resolves
 * runtime-derived member keys against host-observed acquisition units.
 */

export const HISTORICAL_SNAPSHOT_BOUNDARY_PROTOCOL =
  "omega-historical-snapshot-boundary/v1" as const;
export const HISTORICAL_SNAPSHOT_MANIFEST_PROTOCOL =
  "omega-historical-snapshot-manifest/v1" as const;

export type HistoricalSnapshotArtifactKind = "version" | "revision" | "record" | "snapshot";
export type HistoricalSnapshotBoundaryGranularity = "date" | "month" | "year";
export type HistoricalSnapshotRepresentation = "direct" | "wrapped";

export interface HistoricalSnapshotBoundaryContract {
  readonly protocol: typeof HISTORICAL_SNAPSHOT_BOUNDARY_PROTOCOL;
  readonly selection: "latest-at-or-before";
  readonly artifactKind: HistoricalSnapshotArtifactKind;
  readonly boundary: {
    readonly granularity: HistoricalSnapshotBoundaryGranularity;
    /** Normalized closed calendar period: YYYY, YYYY-MM, or YYYY-MM-DD. */
    readonly closedPeriod: string;
    /** Inclusive end of the closed period, always in UTC. */
    readonly inclusiveEndUtc: string;
  };
}

export interface HistoricalSnapshotAcquisitionUnit {
  readonly memberKey: string;
  readonly timestamp: string;
  readonly artifactDigest: string;
  readonly artifactPath: string;
  readonly representation: string;
  /**
   * Optional host-derived SHA-256 of the canonical source-owned payload after removing transport
   * wrappers. It lets byte-distinct direct/wrapped acquisitions prove one semantic revision.
   */
  readonly payloadIdentityDigest?: string;
}

export interface HistoricalSnapshotManifestEntry {
  readonly memberKey: string;
  readonly timestampUtc: string;
  /** Lower-case SHA-256 hex, without a scheme prefix. */
  readonly artifactDigest: string;
  readonly artifactPath: string;
  readonly representation: HistoricalSnapshotRepresentation;
  readonly payloadIdentityDigest?: string;
}

export interface HistoricalSnapshotManifest {
  readonly protocol: typeof HISTORICAL_SNAPSHOT_MANIFEST_PROTOCOL;
  readonly boundaryContract: HistoricalSnapshotBoundaryContract;
  readonly requested: {
    readonly memberCount: number;
    readonly memberKeys: readonly string[];
  };
  readonly covered: {
    readonly memberCount: number;
    readonly memberKeys: readonly string[];
  };
  readonly memberToArtifact: readonly HistoricalSnapshotManifestEntry[];
  readonly sha256: string;
}

export type HistoricalSnapshotRejectionCode =
  | "invalid-normalization-input"
  | "invalid-boundary-contract"
  | "invalid-requested-member-key"
  | "duplicate-requested-member-key"
  | "invalid-acquisition-unit"
  | "invalid-timestamp"
  | "invalid-artifact-digest"
  | "invalid-payload-identity-digest"
  | "invalid-artifact-path"
  | "invalid-representation"
  | "missing-member"
  | "ambiguous-latest-artifact";

export interface HistoricalSnapshotRejectionReason {
  readonly code: HistoricalSnapshotRejectionCode;
  readonly memberKey?: string;
  readonly unitIndex?: number;
}

export interface HistoricalSnapshotNormalizationDiagnostics {
  readonly inputUnitCount: number;
  readonly relevantUnitCount: number;
  readonly excludedAfterBoundaryCount: number;
  readonly deduplicatedIdentityCount: number;
}

export type HistoricalSnapshotNormalizationResult =
  | {
    readonly accepted: true;
    readonly manifest: HistoricalSnapshotManifest;
    readonly diagnostics: HistoricalSnapshotNormalizationDiagnostics;
  }
  | {
    readonly accepted: false;
    readonly requestedMemberKeys: readonly string[];
    readonly coveredMemberKeys: readonly string[];
    readonly reasons: readonly HistoricalSnapshotRejectionReason[];
    readonly diagnostics: HistoricalSnapshotNormalizationDiagnostics;
  };

const REQUEST_RE =
  /\b(last|latest)\s+(?:available\s+)?(versions?|revisions?|records?|snapshots?)\b([^.!?;\n]{0,120}?)\bas\s+of\b/giu;
const KIND_PREFIX_RE =
  /\b(last|latest)\s+(?:available\s+)?(versions?|revisions?|records?|snapshots?)\b/giu;
const SUPERLATIVE_RE = /\b(last|latest)\b/giu;
const OPEN_PERIOD_SUFFIX_RE =
  /^(?:,\s*)?(?:[-\u2013\u2014/]|to\b|through\b|until\b|onward\b|onwards\b|(?:or|and)\s+(?:later|earlier|\d{4})\b|at\s+\d|\d{1,2}:\d{2}|\d{1,2}\s*(?:utc|gmt|[ap]m)\b|noon\b|midnight\b)/iu;
const ABSOLUTE_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const DATE_ONLY_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}$/u;
const SHA256_RE = /^(?:sha256:)?([a-f0-9]{64})$/iu;

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTH_NAME =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

interface ClosedPeriod {
  readonly granularity: HistoricalSnapshotBoundaryGranularity;
  readonly closedPeriod: string;
  readonly inclusiveEndUtc: string;
  readonly matchedLength: number;
}

interface NormalizedAcquisitionUnit extends HistoricalSnapshotManifestEntry {
  readonly epochMs: number;
}

/**
 * Parse an explicit historical snapshot request. Ambiguous or open-ended wording does not activate
 * the contract. Multiple equivalent mentions collapse to one contract; contradictory mentions are
 * rejected by returning `undefined`.
 */
export function parseHistoricalSnapshotBoundary(
  taskText: string,
): HistoricalSnapshotBoundaryContract | undefined {
  const task = String(taskText ?? "");
  const contracts: HistoricalSnapshotBoundaryContract[] = [];

  for (const match of task.matchAll(REQUEST_RE)) {
    const bridge = String(match[3] ?? "");
    // A contrastive clause can bind "as of" to a different request. Stay conservative.
    if (ambiguousBoundaryBridge(bridge)) continue;
    const matchEnd = (match.index ?? 0) + match[0].length;
    const period = parseClosedPeriod(task.slice(matchEnd));
    if (period === undefined) continue;
    const suffix = task.slice(matchEnd + period.matchedLength).trimStart();
    if (OPEN_PERIOD_SUFFIX_RE.test(suffix)) continue;
    const artifactKind = singularArtifactKind(String(match[2] ?? ""));
    if (artifactKind === undefined) continue;
    contracts.push(boundaryContract(artifactKind, period));
  }

  for (const match of task.matchAll(KIND_PREFIX_RE)) {
    const prefixEnd = (match.index ?? 0) + match[0].length;
    const artifactKind = singularArtifactKind(String(match[2] ?? ""));
    if (artifactKind === undefined) continue;
    const clauseTail = task.slice(prefixEnd).split(/[.!?;\n]/u, 1)[0]?.slice(0, 120) ?? "";
    for (const connector of clauseTail.matchAll(/\b(?:in|for)\b/giu)) {
      const bridge = clauseTail.slice(0, connector.index ?? 0);
      if (ambiguousBoundaryBridge(bridge)) continue;
      const periodStart = prefixEnd + (connector.index ?? 0) + connector[0].length;
      const period = parseClosedPeriod(task.slice(periodStart));
      if (period === undefined) continue;
      const suffix = task.slice(periodStart + period.matchedLength).trimStart();
      if (OPEN_PERIOD_SUFFIX_RE.test(suffix)) continue;
      contracts.push(boundaryContract(artifactKind, period));
    }
  }

  for (const match of task.matchAll(SUPERLATIVE_RE)) {
    const matchEnd = (match.index ?? 0) + match[0].length;
    const period = parseClosedPeriod(task.slice(matchEnd));
    if (period === undefined) continue;
    const periodEnd = matchEnd + period.matchedLength;
    const kindMatch = task.slice(periodEnd).match(/^\s+(?:available\s+)?(versions?|revisions?|records?|snapshots?)\b/iu);
    if (kindMatch === null) continue;
    const suffix = task.slice(periodEnd + kindMatch[0].length).trimStart();
    if (OPEN_PERIOD_SUFFIX_RE.test(suffix)) continue;
    const artifactKind = singularArtifactKind(String(kindMatch[1] ?? ""));
    if (artifactKind === undefined) continue;
    contracts.push(boundaryContract(artifactKind, period));
  }

  if (contracts.length === 0) return undefined;
  const byMeaning = new Map(contracts.map((contract) => [canonicalJson(contract), contract]));
  return byMeaning.size === 1 ? byMeaning.values().next().value : undefined;
}

function ambiguousBoundaryBridge(bridge: string): boolean {
  return /\b(?:but|however|whereas|last|latest)\b/iu.test(bridge);
}

function boundaryContract(
  artifactKind: HistoricalSnapshotArtifactKind,
  period: ClosedPeriod,
): HistoricalSnapshotBoundaryContract {
  return {
    protocol: HISTORICAL_SNAPSHOT_BOUNDARY_PROTOCOL,
    selection: "latest-at-or-before",
    artifactKind,
    boundary: {
      granularity: period.granularity,
      closedPeriod: period.closedPeriod,
      inclusiveEndUtc: period.inclusiveEndUtc,
    },
  };
}

/** Normalize the deliberately small direct/wrapped representation vocabulary. */
export function normalizeHistoricalSnapshotRepresentation(
  label: string,
): HistoricalSnapshotRepresentation | undefined {
  if (typeof label !== "string") return undefined;
  const tokens = label
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return undefined;
  const allowed = new Set([
    "artifact",
    "content",
    "direct",
    "native",
    "payload",
    "representation",
    "source",
    "unwrapped",
    "wrapped",
    "wrapper",
  ]);
  if (tokens.some((token) => !allowed.has(token))) return undefined;
  const direct = tokens.includes("direct") || tokens.includes("unwrapped");
  const wrapped = tokens.includes("wrapped") || tokens.includes("wrapper");
  if (direct === wrapped) return undefined;
  return direct ? "direct" : "wrapped";
}

/**
 * Resolve one latest eligible artifact for every runtime-derived member key. The operation is pure:
 * it never reads artifact content and never infers members from the supplied units.
 */
export function normalizeHistoricalSnapshotAcquisitions(input: {
  readonly contract: HistoricalSnapshotBoundaryContract;
  readonly requestedMemberKeys: readonly string[];
  readonly units: readonly HistoricalSnapshotAcquisitionUnit[];
}): HistoricalSnapshotNormalizationResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return rejection(
      [],
      [],
      [{ code: "invalid-normalization-input" }],
      emptyNormalizationDiagnostics(),
    );
  }
  const runtimeInput = input as Partial<typeof input>;
  const units = runtimeInput.units;
  const diagnostics = {
    inputUnitCount: Array.isArray(units) ? units.length : 0,
    relevantUnitCount: 0,
    excludedAfterBoundaryCount: 0,
    deduplicatedIdentityCount: 0,
  };
  const normalizedContract = normalizeBoundaryContract(runtimeInput.contract as HistoricalSnapshotBoundaryContract);
  if (normalizedContract === undefined) {
    return rejection([], [], [{ code: "invalid-boundary-contract" }], diagnostics);
  }
  if (!Array.isArray(runtimeInput.requestedMemberKeys)) {
    return rejection([], [], [{ code: "invalid-requested-member-key" }], diagnostics);
  }
  if (!Array.isArray(units)) {
    return rejection([], [], [{ code: "invalid-acquisition-unit" }], diagnostics);
  }

  const requested: string[] = [];
  const requestedSet = new Set<string>();
  const requestReasons: HistoricalSnapshotRejectionReason[] = [];
  for (const value of runtimeInput.requestedMemberKeys) {
    if (typeof value !== "string" || value.trim().length === 0) {
      requestReasons.push({ code: "invalid-requested-member-key" });
      continue;
    }
    const memberKey = value.trim();
    if (requestedSet.has(memberKey)) {
      requestReasons.push({ code: "duplicate-requested-member-key", memberKey });
      continue;
    }
    requestedSet.add(memberKey);
    requested.push(memberKey);
  }
  if (runtimeInput.requestedMemberKeys.length === 0) {
    requestReasons.push({ code: "invalid-requested-member-key" });
  }
  if (requestReasons.length > 0) {
    return rejection(requested, [], requestReasons, diagnostics);
  }

  const boundaryMs = Date.parse(normalizedContract.boundary.inclusiveEndUtc);
  const byMember = new Map<string, NormalizedAcquisitionUnit[]>();
  const invalidMembers = new Set<string>();
  const reasons: HistoricalSnapshotRejectionReason[] = [];
  const identities = new Map<string, NormalizedAcquisitionUnit>();

  for (let unitIndex = 0; unitIndex < units.length; unitIndex += 1) {
    const unit = units[unitIndex];
    if (typeof unit !== "object" || unit === null || Array.isArray(unit)) {
      reasons.push({ code: "invalid-acquisition-unit", unitIndex });
      continue;
    }
    if (typeof unit.memberKey !== "string") {
      reasons.push({ code: "invalid-acquisition-unit", unitIndex });
      continue;
    }
    const memberKey = unit.memberKey.trim();
    if (!requestedSet.has(memberKey)) continue;
    diagnostics.relevantUnitCount += 1;

    const normalizedTimestamp = normalizeTimestamp(unit.timestamp);
    if (normalizedTimestamp === undefined) {
      invalidMembers.add(memberKey);
      reasons.push({ code: "invalid-timestamp", memberKey, unitIndex });
      continue;
    }
    if (normalizedTimestamp.epochMs > boundaryMs) {
      diagnostics.excludedAfterBoundaryCount += 1;
      continue;
    }

    const digest = normalizeDigest(unit.artifactDigest);
    if (digest === undefined) {
      invalidMembers.add(memberKey);
      reasons.push({ code: "invalid-artifact-digest", memberKey, unitIndex });
      continue;
    }
    const artifactPath = normalizeArtifactPath(unit.artifactPath);
    if (artifactPath === undefined) {
      invalidMembers.add(memberKey);
      reasons.push({ code: "invalid-artifact-path", memberKey, unitIndex });
      continue;
    }
    const representation = normalizeHistoricalSnapshotRepresentation(unit.representation);
    if (representation === undefined) {
      invalidMembers.add(memberKey);
      reasons.push({ code: "invalid-representation", memberKey, unitIndex });
      continue;
    }
    const payloadIdentityDigest = unit.payloadIdentityDigest === undefined
      ? undefined
      : normalizeDigest(unit.payloadIdentityDigest);
    if (unit.payloadIdentityDigest !== undefined && payloadIdentityDigest === undefined) {
      invalidMembers.add(memberKey);
      reasons.push({ code: "invalid-payload-identity-digest", memberKey, unitIndex });
      continue;
    }
    const normalized: NormalizedAcquisitionUnit = {
      memberKey,
      timestampUtc: normalizedTimestamp.timestampUtc,
      artifactDigest: digest,
      artifactPath,
      representation,
      ...(payloadIdentityDigest !== undefined ? { payloadIdentityDigest } : {}),
      epochMs: normalizedTimestamp.epochMs,
    };
    const identity = payloadIdentityDigest === undefined
      ? canonicalJson(normalized)
      : canonicalJson({ memberKey, timestampUtc: normalized.timestampUtc, payloadIdentityDigest });
    const previous = identities.get(identity);
    if (previous !== undefined) {
      diagnostics.deduplicatedIdentityCount += 1;
      if (canonicalRepresentativeRank(normalized) < canonicalRepresentativeRank(previous)) {
        const existing = byMember.get(memberKey) ?? [];
        const previousIndex = existing.indexOf(previous);
        if (previousIndex >= 0) existing[previousIndex] = normalized;
        identities.set(identity, normalized);
      }
      continue;
    }
    identities.set(identity, normalized);
    const existing = byMember.get(memberKey) ?? [];
    existing.push(normalized);
    byMember.set(memberKey, existing);
  }

  const selected = new Map<string, HistoricalSnapshotManifestEntry>();
  for (const memberKey of requested) {
    if (invalidMembers.has(memberKey)) continue;
    const eligible = byMember.get(memberKey) ?? [];
    if (eligible.length === 0) {
      reasons.push({ code: "missing-member", memberKey });
      continue;
    }
    const greatestTimestamp = Math.max(...eligible.map((unit) => unit.epochMs));
    const latest = eligible.filter((unit) => unit.epochMs === greatestTimestamp);
    if (latest.length !== 1) {
      reasons.push({ code: "ambiguous-latest-artifact", memberKey });
      continue;
    }
    const unit = latest[0];
    if (unit === undefined) continue;
    selected.set(memberKey, {
      memberKey: unit.memberKey,
      timestampUtc: unit.timestampUtc,
      artifactDigest: unit.artifactDigest,
      artifactPath: unit.artifactPath,
      representation: unit.representation,
      ...(unit.payloadIdentityDigest !== undefined
        ? { payloadIdentityDigest: unit.payloadIdentityDigest }
        : {}),
    });
  }

  const coveredMemberKeys = requested.filter((memberKey) => selected.has(memberKey));
  if (reasons.length > 0 || coveredMemberKeys.length !== requested.length) {
    return rejection(requested, coveredMemberKeys, reasons, diagnostics);
  }

  const memberToArtifact = requested.flatMap((memberKey) => {
    const entry = selected.get(memberKey);
    return entry === undefined ? [] : [entry];
  });
  const body = {
    protocol: HISTORICAL_SNAPSHOT_MANIFEST_PROTOCOL,
    boundaryContract: normalizedContract,
    requested: { memberCount: requested.length, memberKeys: requested },
    covered: { memberCount: coveredMemberKeys.length, memberKeys: coveredMemberKeys },
    memberToArtifact,
  } as const;
  const manifest: HistoricalSnapshotManifest = {
    ...body,
    sha256: canonicalSha256(body),
  };
  return { accepted: true, manifest, diagnostics };
}

function canonicalRepresentativeRank(unit: NormalizedAcquisitionUnit): string {
  // Prefer the unwrapped source-owned artifact when both representations encode the same canonical
  // payload, then use content address/path for a stable order independent of settlement order.
  return canonicalJson([
    unit.representation === "direct" ? 0 : 1,
    unit.artifactDigest,
    unit.artifactPath,
  ]);
}

function parseClosedPeriod(tail: string): ClosedPeriod | undefined {
  const prefix = tail.match(/^\s*(?:(?:the\s+)?end\s+of\s+)?/iu)?.[0] ?? "";
  const value = tail.slice(prefix.length);
  const patterns: readonly {
    readonly granularity: HistoricalSnapshotBoundaryGranularity;
    readonly regex: RegExp;
    readonly parts: (match: RegExpMatchArray) => readonly [number, number, number];
  }[] = [
    {
      granularity: "date",
      regex: /^(\d{4})-(\d{2})-(\d{2})(?![-\dTt])/u,
      parts: (match) => [Number(match[1]), Number(match[2]), Number(match[3])],
    },
    {
      granularity: "date",
      regex: new RegExp(`^(${MONTH_NAME})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,)?\\s+(\\d{4})\\b`, "iu"),
      parts: (match) => [Number(match[3]), monthNumber(match[1]), Number(match[2])],
    },
    {
      granularity: "date",
      regex: new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAME})(?:,)?\\s+(\\d{4})\\b`, "iu"),
      parts: (match) => [Number(match[3]), monthNumber(match[2]), Number(match[1])],
    },
    {
      granularity: "month",
      regex: /^(\d{4})-(\d{2})(?![-\d])/u,
      parts: (match) => [Number(match[1]), Number(match[2]), 1],
    },
    {
      granularity: "month",
      regex: new RegExp(`^(${MONTH_NAME})\\s+(\\d{4})\\b`, "iu"),
      parts: (match) => [Number(match[2]), monthNumber(match[1]), 1],
    },
    {
      granularity: "year",
      regex: /^(\d{4})(?![-\d])/u,
      parts: (match) => [Number(match[1]), 1, 1],
    },
  ];

  for (const pattern of patterns) {
    const match = value.match(pattern.regex);
    if (match === null) continue;
    const [year, month, day] = pattern.parts(match);
    const period = closedPeriod(pattern.granularity, year, month, day);
    if (period === undefined) return undefined;
    return { ...period, matchedLength: prefix.length + match[0].length };
  }
  return undefined;
}

function closedPeriod(
  granularity: HistoricalSnapshotBoundaryGranularity,
  year: number,
  month: number,
  day: number,
): Omit<ClosedPeriod, "matchedLength"> | undefined {
  if (!validDateParts(year, month, day)) return undefined;
  const pad = (value: number): string => String(value).padStart(2, "0");
  if (granularity === "year") {
    return {
      granularity,
      closedPeriod: String(year).padStart(4, "0"),
      inclusiveEndUtc: new Date(Date.UTC(year + 1, 0, 1) - 1).toISOString(),
    };
  }
  if (granularity === "month") {
    return {
      granularity,
      closedPeriod: `${String(year).padStart(4, "0")}-${pad(month)}`,
      inclusiveEndUtc: new Date(Date.UTC(year, month, 1) - 1).toISOString(),
    };
  }
  return {
    granularity,
    closedPeriod: `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`,
    inclusiveEndUtc: new Date(Date.UTC(year, month - 1, day + 1) - 1).toISOString(),
  };
}

function validDateParts(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 1000 || year > 9998) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function normalizeBoundaryContract(
  contract: HistoricalSnapshotBoundaryContract,
): HistoricalSnapshotBoundaryContract | undefined {
  if (
    contract?.protocol !== HISTORICAL_SNAPSHOT_BOUNDARY_PROTOCOL
    || contract.selection !== "latest-at-or-before"
    || !(["version", "revision", "record", "snapshot"] as const).includes(contract.artifactKind)
  ) return undefined;
  const closed = contract.boundary?.closedPeriod;
  if (typeof closed !== "string") return undefined;
  const reparsed = parseClosedPeriod(` ${closed}`);
  if (
    reparsed === undefined
    || reparsed.granularity !== contract.boundary.granularity
    || reparsed.closedPeriod !== closed
    || reparsed.inclusiveEndUtc !== contract.boundary.inclusiveEndUtc
  ) return undefined;
  return boundaryContract(contract.artifactKind, reparsed);
}

function normalizeTimestamp(
  value: string,
): { readonly epochMs: number; readonly timestampUtc: string } | undefined {
  if (typeof value !== "string") return undefined;
  const timestamp = value.trim();
  const deterministic = DATE_ONLY_TIMESTAMP_RE.test(timestamp)
    ? `${timestamp}T00:00:00.000Z`
    : timestamp;
  if (!DATE_ONLY_TIMESTAMP_RE.test(timestamp) && !ABSOLUTE_TIMESTAMP_RE.test(timestamp)) return undefined;
  const calendar = timestamp.match(/^(\d{4})-(\d{2})-(\d{2})/u);
  if (
    calendar === null
    || !validDateParts(Number(calendar[1]), Number(calendar[2]), Number(calendar[3]))
  ) return undefined;
  const epochMs = Date.parse(deterministic);
  if (!Number.isFinite(epochMs)) return undefined;
  const timestampUtc = new Date(epochMs).toISOString();
  if (DATE_ONLY_TIMESTAMP_RE.test(timestamp) && timestampUtc.slice(0, 10) !== timestamp) return undefined;
  return { epochMs, timestampUtc };
}

function normalizeDigest(value: string): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().match(SHA256_RE)?.[1]?.toLowerCase();
}

function normalizeArtifactPath(value: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const artifactPath = value.trim();
  return artifactPath.length > 0 && !/[\u0000-\u001f\u007f]/u.test(artifactPath)
    ? artifactPath
    : undefined;
}

function singularArtifactKind(value: string): HistoricalSnapshotArtifactKind | undefined {
  const singular = value.toLowerCase().replace(/s$/u, "");
  return (["version", "revision", "record", "snapshot"] as const).find((kind) => kind === singular);
}

function monthNumber(value: string | undefined): number {
  return MONTHS[String(value ?? "").toLowerCase()] ?? Number.NaN;
}

function rejection(
  requestedMemberKeys: readonly string[],
  coveredMemberKeys: readonly string[],
  reasons: readonly HistoricalSnapshotRejectionReason[],
  diagnostics: HistoricalSnapshotNormalizationDiagnostics,
): HistoricalSnapshotNormalizationResult {
  return { accepted: false, requestedMemberKeys, coveredMemberKeys, reasons, diagnostics };
}

function emptyNormalizationDiagnostics(): HistoricalSnapshotNormalizationDiagnostics {
  return {
    inputUnitCount: 0,
    relevantUnitCount: 0,
    excludedAfterBoundaryCount: 0,
    deduplicatedIdentityCount: 0,
  };
}

function canonicalSha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}
