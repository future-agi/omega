import { ownField, regExpExec } from "./internal/own-fields.js";
import { isQuarantinedMemoryRecord } from "./memory-quarantine.js";
import { supersededMemoryIds } from "./memory-supersession.js";
import { readBitemporalEnvelope } from "./temporal/envelope.js";
import type { JsonObject, MemoryRecord } from "./types.js";

/** A normalized claim extracted from a memory record's metadata or plain-language content. */
export interface ExtractedPlainClaim {
  readonly subject: string;
  readonly relation: string;
  readonly key: string;
  readonly value: string;
  readonly explicitSupersession: boolean;
  readonly negatedValues: readonly string[];
}

/** A detected contradiction or plain-language supersession pair between two live records in the same tenancy. */
export interface PlainLanguageContradiction {
  readonly older: MemoryRecord;
  readonly newer: MemoryRecord;
  readonly subject: string;
  readonly kind: "supersession" | "contradiction";
  readonly explicitSupersession: boolean;
  readonly reason: string;
}

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Normalize record content for exact/normalized duplicate detection (case-insensitive, collapsed whitespace). */
export function normalizeMemoryDuplicateText(content: string): string {
  return normalizeWhitespace(content).toLowerCase();
}

function encodeKeyParts(parts: readonly string[]): string {
  return parts.map((part) => `${part.length}:${part}`).join("|");
}

/** Tenancy + scope + kind partition key for safe duplicate and contradiction comparison. */
export function memoryTenancyDuplicateKey(record: Pick<MemoryRecord, "scope" | "kind" | "orgId" | "workspaceId" | "ownerId" | "agentId" | "sessionId">): string {
  return encodeKeyParts([
    String(ownField(record, "scope") ?? ""),
    String(ownField(record, "kind") ?? ""),
    String(ownField(record, "orgId") ?? ""),
    String(ownField(record, "workspaceId") ?? ""),
    String(ownField(record, "ownerId") ?? ""),
    String(ownField(record, "agentId") ?? ""),
    String(ownField(record, "sessionId") ?? "")
  ]);
}

/** Tenancy partition key (across kinds) for contradiction comparison within one tenant boundary. */
export function memoryTenancyPartitionKey(record: Pick<MemoryRecord, "scope" | "orgId" | "workspaceId" | "ownerId" | "agentId" | "sessionId">): string {
  return encodeKeyParts([
    String(ownField(record, "scope") ?? ""),
    String(ownField(record, "orgId") ?? ""),
    String(ownField(record, "workspaceId") ?? ""),
    String(ownField(record, "ownerId") ?? ""),
    String(ownField(record, "agentId") ?? ""),
    String(ownField(record, "sessionId") ?? "")
  ]);
}

const TEMPORAL_TAIL_RE =
  /\s+(?:last\s+(?:week|month|year|night|friday|monday|tuesday|wednesday|thursday|saturday|sunday)|yesterday|today|recently|now|currently|since\s+\S+|in\s+\d{4}|as\s+of\s+\S+)$/i;

function cleanClaimValue(raw: string): string {
  const firstClause = raw.split(/[;.\n!?]/, 1)[0] ?? raw;
  const withoutTemporal = firstClause.trim().replace(TEMPORAL_TAIL_RE, "").trim();
  return normalizeWhitespace(withoutTemporal).replace(/^["']|["']$/g, "").toLowerCase();
}

interface PredicateFamilyRule {
  readonly relation: string;
  readonly pattern: RegExp;
  readonly supersedingVerbs?: ReadonlySet<string>;
}

const PREDICATE_RULES: readonly PredicateFamilyRule[] = [
  {
    relation: "location",
    pattern: /^([a-z][a-z0-9 _-]{1,40}?)\s+(lives in|live in|resides in|reside in|is based in|based in|located in|is located in|moved to|relocated to|is living in)\s+(.+)$/i,
    supersedingVerbs: new Set(["moved to", "relocated to"])
  },
  {
    relation: "workplace",
    pattern: /^([a-z][a-z0-9 _-]{1,40}?)\s+(works at|work at|works for|work for|is employed at|employed at|joined|moved to work at|switched to working at)\s+(.+)$/i,
    supersedingVerbs: new Set(["joined", "moved to work at", "switched to working at"])
  },
  {
    relation: "preference",
    pattern: /^([a-z][a-z0-9 _-]{1,40}?)\s+(prefers|prefer|uses|use|switched to|migrated to|defaults to|is set to|runs on)\s+(.+)$/i,
    supersedingVerbs: new Set(["switched to", "migrated to"])
  },
  {
    relation: "state",
    pattern: /^([a-z][a-z0-9 _-]{1,40}?)\s+(is|are|became)\s+(.+)$/i,
    supersedingVerbs: new Set(["became"])
  }
];

const EXPLICIT_SUPERSESSION_CUE_RE =
  /\b(?:no longer|not\s+\w+\s+anymore|anymore|moved to|relocated to|switched from|switched to|migrated from|migrated to|changed from|changed to|replaced\b|instead of|formerly|used to)\b/i;

const NEGATED_OBJECT_PATTERNS: readonly RegExp[] = [
  /\bno longer\s+(?:lives? in|resides? in|works? (?:at|for)|uses?|prefers?|runs? on|is|are)\s+([^;,.!?]+)/gi,
  /\b(?:moved|relocated|switched|migrated|changed)\s+from\s+([^;,.!?]+?)\s+to\s+([^;,.!?]+)/gi,
  /\binstead of\s+([^;,.!?]+)/gi,
  /\bused to\s+(?:live in|reside in|work (?:at|for)|use|prefer)\s+([^;,.!?]+)/gi
];

function extractNegatedValues(text: string): string[] {
  const out: string[] = [];
  for (const re of NEGATED_OBJECT_PATTERNS) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const captured = match[1];
      if (captured !== undefined) {
        const cleaned = cleanClaimValue(captured);
        if (cleaned.length > 0 && !out.includes(cleaned)) {
          out.push(cleaned);
        }
      }
    }
  }
  return out;
}

/** Extract structured metadata or plain-language subject/relation/value claims from one record. */
export function extractPlainClaim(record: Pick<MemoryRecord, "content" | "metadata">): ExtractedPlainClaim | undefined {
  const meta = record.metadata;
  if (meta !== undefined) {
    const fact = ownField(meta, "fact");
    if (fact !== null && typeof fact === "object" && !Array.isArray(fact)) {
      const subject = ownField(fact as JsonObject, "subject");
      const relation = ownField(fact as JsonObject, "relation");
      const obj = ownField(fact as JsonObject, "object");
      if (typeof subject === "string" && typeof relation === "string" && typeof obj === "string") {
        const s = subject.trim().toLowerCase();
        const r = relation.trim().toLowerCase();
        const v = obj.trim().toLowerCase();
        if (s.length > 0 && r.length > 0 && v.length > 0) {
          return {
            subject: s,
            relation: r,
            key: `${s}::${r}`,
            value: v,
            explicitSupersession: EXPLICIT_SUPERSESSION_CUE_RE.test(record.content),
            negatedValues: extractNegatedValues(record.content)
          };
        }
      }
    }
    const subjectKey = ownField(meta, "subjectKey");
    if (typeof subjectKey === "string" && subjectKey.trim().length > 0) {
      const s = subjectKey.trim().toLowerCase();
      return {
        subject: s,
        relation: "subject",
        key: `subject::${s}`,
        value: record.content.trim().toLowerCase(),
        explicitSupersession: EXPLICIT_SUPERSESSION_CUE_RE.test(record.content),
        negatedValues: extractNegatedValues(record.content)
      };
    }
  }

  const trimmed = normalizeWhitespace(record.content).replace(/[.!?]+$/, "");
  if (trimmed.length === 0) {
    return undefined;
  }

  // Handle "X moved/switched/migrated/changed from OLD to NEW" cleanly.
  const fromToMatch =
    /^([a-z][a-z0-9 _-]{1,40}?)\s+(moved|relocated|switched|migrated|changed)\s+from\s+(.+?)\s+to\s+(.+)$/i.exec(trimmed);
  if (fromToMatch !== null) {
    const subject = fromToMatch[1]!.trim().toLowerCase();
    const verb = fromToMatch[2]!.trim().toLowerCase();
    const oldVal = cleanClaimValue(fromToMatch[3]!);
    const newVal = cleanClaimValue(fromToMatch[4]!);
    const relation = verb === "moved" || verb === "relocated" ? "location" : "preference";
    const negated = extractNegatedValues(trimmed);
    if (oldVal.length > 0 && !negated.includes(oldVal)) {
      negated.unshift(oldVal);
    }
    return {
      subject,
      relation,
      key: `${subject}::${relation}`,
      value: newVal,
      explicitSupersession: true,
      negatedValues: negated
    };
  }

  const firstClause = trimmed.split(/[;]/, 1)[0]?.trim() ?? trimmed;
  const negatedValues = extractNegatedValues(trimmed);
  const hasCue = EXPLICIT_SUPERSESSION_CUE_RE.test(trimmed);

  for (const rule of PREDICATE_RULES) {
    const match = regExpExec(rule.pattern, firstClause);
    if (match === null) continue;
    const subject = match[1]?.trim().toLowerCase();
    const verb = match[2]?.trim().toLowerCase();
    const rawObj = match[3];
    if (!subject || subject.length < 2 || !verb || !rawObj) continue;
    const value = cleanClaimValue(rawObj);
    if (value.length === 0) continue;
    const supersedingVerb = rule.supersedingVerbs?.has(verb) === true;
    return {
      subject,
      relation: rule.relation,
      key: `${subject}::${rule.relation}`,
      value,
      explicitSupersession: supersedingVerb || hasCue || negatedValues.length > 0,
      negatedValues
    };
  }

  return undefined;
}

function recordTimestampMs(record: MemoryRecord): number {
  const updated = Date.parse(record.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(record.createdAt);
  return Number.isFinite(created) ? created : 0;
}

function isAlreadyResolvedOrSuperseded(record: MemoryRecord, supersededIds: ReadonlySet<string>): boolean {
  if (supersededIds.has(record.id)) return true;
  if (ownField(record.metadata ?? {}, "conflict_resolved") === true) return true;
  try {
    if (readBitemporalEnvelope(record.metadata)?.supersededBy !== undefined) return true;
  } catch {
    // ignore damaged envelope
  }
  return false;
}

/**
 * Detect plain-language contradictions and supersessions across live memory records within the same
 * tenancy boundary (e.g. "Alice lives in Paris." vs "Alice moved to Berlin last month; she no longer lives in Paris.").
 */
export function detectPlainLanguageContradictions(
  records: readonly MemoryRecord[],
  options: { readonly includeResolved?: boolean } = {}
): readonly PlainLanguageContradiction[] {
  const includeResolved = options.includeResolved === true;
  const byTenant = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    if (isQuarantinedMemoryRecord(record)) continue;
    const key = memoryTenancyPartitionKey(record);
    const list = byTenant.get(key) ?? [];
    list.push(record);
    byTenant.set(key, list);
  }

  const findings: PlainLanguageContradiction[] = [];
  const seenPairs = new Set<string>();

  for (const tenantRecords of byTenant.values()) {
    const supersededIds = supersededMemoryIds(tenantRecords);
    const eligible = includeResolved
      ? tenantRecords
      : tenantRecords.filter((record) => !isAlreadyResolvedOrSuperseded(record, supersededIds));
    if (eligible.length < 2) continue;

    // Preserve insertion order when timestamps tie so the later write is ordered as `newer`.
    const indexed = eligible.map((record, index) => ({
      record,
      index,
      claim: extractPlainClaim(record),
      normalizedContent: normalizeMemoryDuplicateText(record.content)
    }));

    const byClaimKey = new Map<string, typeof indexed>();
    for (const item of indexed) {
      if (item.claim === undefined) continue;
      const bucket = byClaimKey.get(item.claim.key) ?? [];
      bucket.push(item);
      byClaimKey.set(item.claim.key, bucket);
    }

    for (const [claimKey, bucket] of byClaimKey) {
      if (bucket.length < 2) continue;
      const ordered = [...bucket].sort(
        (a, b) => recordTimestampMs(a.record) - recordTimestampMs(b.record) || a.index - b.index
      );
      for (let i = 0; i < ordered.length; i += 1) {
        for (let j = i + 1; j < ordered.length; j += 1) {
          const left = ordered[i]!;
          const right = ordered[j]!;
          if (left.claim === undefined || right.claim === undefined) continue;
          if (left.claim.value === right.claim.value) continue;
          if (left.normalizedContent === right.normalizedContent) continue;

          // Determine supersession direction: explicit supersession cue overrides tie-breaking.
          const rightSupersedesLeft =
            right.claim.explicitSupersession
            || right.claim.negatedValues.some((neg) => left.claim!.value.includes(neg) || left.normalizedContent.includes(neg));
          const leftSupersedesRight =
            !rightSupersedesLeft
            && (left.claim.explicitSupersession
              || left.claim.negatedValues.some((neg) => right.claim!.value.includes(neg) || right.normalizedContent.includes(neg)));

          const newer = leftSupersedesRight ? left.record : right.record;
          const older = leftSupersedesRight ? right.record : left.record;
          const explicitSupersession = rightSupersedesLeft || leftSupersedesRight;
          const pairKey = [older.id, newer.id].sort().join(":");
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);

          const newerClaim = leftSupersedesRight ? left.claim : right.claim;
          const olderClaim = leftSupersedesRight ? right.claim : left.claim;
          findings.push({
            older,
            newer,
            subject: claimKey,
            kind: explicitSupersession ? "supersession" : "contradiction",
            explicitSupersession,
            reason: explicitSupersession
              ? `Superseding update for "${claimKey}": "${newerClaim.value.slice(0, 60)}" replaces "${olderClaim.value.slice(0, 60)}"`
              : `Conflicting values for "${claimKey}": "${olderClaim.value.slice(0, 60)}" vs "${newerClaim.value.slice(0, 60)}"`
          });
        }
      }
    }

    // Secondary pass: explicit "no longer <phrase>" negation targeting an earlier record sharing the subject.
    const orderedAll = [...indexed].sort(
      (a, b) => recordTimestampMs(a.record) - recordTimestampMs(b.record) || a.index - b.index
    );
    for (let i = 0; i < orderedAll.length; i += 1) {
      const older = orderedAll[i]!;
      for (let j = i + 1; j < orderedAll.length; j += 1) {
        const newer = orderedAll[j]!;
        if (older.normalizedContent === newer.normalizedContent) continue;
        const pairKey = [older.record.id, newer.record.id].sort().join(":");
        if (seenPairs.has(pairKey)) continue;
        const negated = extractNegatedValues(newer.record.content);
        if (negated.length === 0) continue;
        const matchedNeg = negated.find((val) => val.length >= 3 && older.normalizedContent.includes(val));
        if (matchedNeg === undefined) continue;
        // Require a shared subject token (first content word of older record appears in newer record).
        const subjectToken = older.normalizedContent.split(/[^a-z0-9]+/)[0];
        if (!subjectToken || subjectToken.length < 2 || !newer.normalizedContent.includes(subjectToken)) continue;
        seenPairs.add(pairKey);
        findings.push({
          older: older.record,
          newer: newer.record,
          subject: `${subjectToken}::supersession`,
          kind: "supersession",
          explicitSupersession: true,
          reason: `Plain-language supersession: newer record states "${subjectToken}" no longer matches "${matchedNeg}"`
        });
      }
    }
  }

  return findings;
}
