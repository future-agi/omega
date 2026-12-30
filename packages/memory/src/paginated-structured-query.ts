export interface StructuredMemoryRecord {
  readonly id: string;
  readonly content: string;
  readonly timestamp?: string;
  readonly sourceType?: string;
  readonly category?: string;
  readonly participants?: readonly string[];
  readonly location?: string;
  readonly attachmentIds?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PaginatedQueryFilter {
  readonly startTime?: string;
  readonly endTime?: string;
  readonly sourceType?: string;
  readonly category?: string;
  readonly participant?: string;
  readonly location?: string;
  readonly textContains?: string;
  readonly hasAttachments?: boolean;
  readonly offset?: number;
  readonly limit?: number;
  readonly summaryFields?: readonly string[];
}

export interface PaginatedQueryResult<T extends StructuredMemoryRecord = StructuredMemoryRecord> {
  readonly items: readonly T[];
  readonly totalMatchingCount: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextOffset: number | null;
  readonly fieldDistributionSummary: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

const DEFAULT_PAGE_LIMIT = 40;
const MAX_PAGE_LIMIT = 200;
const DEFAULT_INDEX_WINDOW_CHARS = 1024;

function parseTimestampMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function normalizeLower(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function buildMetadataPrependedIndexText(
  record: StructuredMemoryRecord,
  maxChars: number = DEFAULT_INDEX_WINDOW_CHARS,
): string {
  const headerParts: string[] = [];
  if (record.timestamp) headerParts.push(`timestamp=${record.timestamp}`);
  if (record.sourceType) headerParts.push(`sourceType=${record.sourceType}`);
  if (record.category) headerParts.push(`category=${record.category}`);
  if (record.participants && record.participants.length > 0) {
    headerParts.push(`participants=${record.participants.join(",")}`);
  }
  if (record.location) headerParts.push(`location=${record.location}`);
  if (record.attachmentIds && record.attachmentIds.length > 0) {
    headerParts.push(`attachmentIds=${record.attachmentIds.join(",")}`);
  }
  const header = headerParts.length > 0 ? `[${headerParts.join(" | ")}] ` : "";
  const combined = `${header}${record.content}`;
  return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
}

export class PaginatedStructuredQuery<T extends StructuredMemoryRecord = StructuredMemoryRecord> {
  private readonly records: readonly T[];

  constructor(records: readonly T[]) {
    this.records = [...records];
  }

  query(filter: PaginatedQueryFilter = {}): PaginatedQueryResult<T> {
    const startMs = parseTimestampMs(filter.startTime);
    const endMs = parseTimestampMs(filter.endTime);
    const sourceType = filter.sourceType ? normalizeLower(filter.sourceType) : null;
    const category = filter.category ? normalizeLower(filter.category) : null;
    const participant = filter.participant ? normalizeLower(filter.participant) : null;
    const location = filter.location ? normalizeLower(filter.location) : null;
    const textContains = filter.textContains ? normalizeLower(filter.textContains) : null;

    const matched: T[] = [];
    for (const rec of this.records) {
      if (startMs !== null || endMs !== null) {
        const recMs = parseTimestampMs(rec.timestamp);
        if (recMs === null) continue;
        if (startMs !== null && recMs < startMs) continue;
        if (endMs !== null && recMs > endMs) continue;
      }
      if (sourceType && normalizeLower(rec.sourceType) !== sourceType) continue;
      if (category && normalizeLower(rec.category) !== category) continue;
      if (participant) {
        const hasPart = (rec.participants ?? []).some((p) => normalizeLower(p).includes(participant));
        if (!hasPart) continue;
      }
      if (location && !normalizeLower(rec.location).includes(location)) continue;
      if (filter.hasAttachments !== undefined) {
        const hasAtt = Boolean(rec.attachmentIds && rec.attachmentIds.length > 0);
        if (hasAtt !== filter.hasAttachments) continue;
      }
      if (textContains) {
        const haystack = buildMetadataPrependedIndexText(rec, 4096).toLowerCase();
        if (!haystack.includes(textContains)) continue;
      }
      matched.push(rec);
    }

    const totalMatchingCount = matched.length;
    const rawLimit = filter.limit ?? DEFAULT_PAGE_LIMIT;
    const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(rawLimit)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const items = matched.slice(offset, offset + limit);
    const hasMore = offset + items.length < totalMatchingCount;
    const nextOffset = hasMore ? offset + items.length : null;

    const summaryFields = filter.summaryFields ?? ["sourceType", "category"];
    const fieldDistributionSummary: Record<string, Record<string, number>> = {};
    for (const field of summaryFields) {
      const counts: Record<string, number> = {};
      for (const rec of matched) {
        const rawVal =
          field === "sourceType"
            ? rec.sourceType
            : field === "category"
              ? rec.category
              : field === "location"
                ? rec.location
                : rec.metadata?.[field];
        if (rawVal === undefined || rawVal === null || rawVal === "") continue;
        const key = String(rawVal);
        counts[key] = (counts[key] ?? 0) + 1;
      }
      if (Object.keys(counts).length > 0) {
        fieldDistributionSummary[field] = counts;
      }
    }

    return {
      items,
      totalMatchingCount,
      offset,
      limit,
      hasMore,
      nextOffset,
      fieldDistributionSummary,
    };
  }
}
