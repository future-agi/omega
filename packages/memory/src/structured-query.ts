/**
 * Deterministic structured query primitives over memory records.
 *
 * Provides exact time-range filtering, counting, field aggregation, distinct value
 * enumeration, and exhaustive record listing so temporal, quantitative, and
 * set-membership queries never depend on truncated top-k semantic guesses.
 */

export interface StructuredMemoryRecord {
  readonly id: string;
  readonly content: string;
  readonly timestamp?: string | number;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface StructuredFieldFilter {
  readonly field: string;
  readonly equals?: unknown;
  readonly contains?: string;
}

export interface StructuredQueryPredicate {
  readonly startTime?: string | number;
  readonly endTime?: string | number;
  readonly category?: string;
  readonly tag?: string;
  readonly textContains?: string;
  readonly fieldFilters?: readonly StructuredFieldFilter[];
}

export interface StructuredAggregateBucket {
  readonly key: string;
  readonly count: number;
}

export interface StructuredMemoryToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  execute(args: Readonly<Record<string, unknown>>): Promise<unknown>;
}

function toEpochMs(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveField(record: StructuredMemoryRecord, fieldPath: string): unknown {
  const parts = fieldPath.split(".").filter((p) => p.length > 0);
  if (parts.length === 0) return undefined;

  let current: unknown = record;
  if (parts[0] !== "metadata" && !(parts[0]! in record) && record.metadata && parts[0]! in record.metadata) {
    current = record.metadata;
  }

  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export class StructuredMemoryQuery {
  private readonly records: readonly StructuredMemoryRecord[];

  constructor(records: readonly StructuredMemoryRecord[]) {
    this.records = [...records];
  }

  private matches(record: StructuredMemoryRecord, predicate?: StructuredQueryPredicate): boolean {
    if (!predicate) return true;

    const startMs = toEpochMs(predicate.startTime);
    const endMs = toEpochMs(predicate.endTime);
    if (startMs !== null || endMs !== null) {
      const recMs = toEpochMs(record.timestamp);
      if (recMs === null) return false;
      if (startMs !== null && recMs < startMs) return false;
      if (endMs !== null && recMs > endMs) return false;
    }

    if (predicate.category !== undefined) {
      if ((record.category ?? "").toLowerCase() !== predicate.category.toLowerCase()) {
        return false;
      }
    }

    if (predicate.tag !== undefined) {
      const targetTag = predicate.tag.toLowerCase();
      const tags = record.tags ?? [];
      if (!tags.some((t) => t.toLowerCase() === targetTag)) {
        return false;
      }
    }

    if (predicate.textContains !== undefined && predicate.textContains.length > 0) {
      const needle = predicate.textContains.toLowerCase();
      if (!record.content.toLowerCase().includes(needle)) {
        return false;
      }
    }

    if (predicate.fieldFilters) {
      for (const filter of predicate.fieldFilters) {
        const val = resolveField(record, filter.field);
        if (filter.equals !== undefined) {
          if (typeof val === "string" && typeof filter.equals === "string") {
            if (val.toLowerCase() !== filter.equals.toLowerCase()) return false;
          } else if (val !== filter.equals) {
            return false;
          }
        }
        if (filter.contains !== undefined) {
          if (val === undefined || val === null) return false;
          const asStr = typeof val === "string" ? val : JSON.stringify(val);
          if (!asStr.toLowerCase().includes(filter.contains.toLowerCase())) {
            return false;
          }
        }
      }
    }

    return true;
  }

  filterByTimeRange(
    startTime?: string | number,
    endTime?: string | number,
    predicate?: Omit<StructuredQueryPredicate, "startTime" | "endTime">,
  ): readonly StructuredMemoryRecord[] {
    return this.listMatchingRecords({
      ...predicate,
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
    });
  }

  countMatching(predicate?: StructuredQueryPredicate): number {
    let count = 0;
    for (const record of this.records) {
      if (this.matches(record, predicate)) count += 1;
    }
    return count;
  }

  aggregateByField(
    field: string,
    predicate?: StructuredQueryPredicate,
  ): readonly StructuredAggregateBucket[] {
    const counts = new Map<string, number>();
    for (const record of this.records) {
      if (!this.matches(record, predicate)) continue;
      const val = resolveField(record, field);
      if (val === undefined || val === null) continue;
      const values = Array.isArray(val) ? val : [val];
      for (const item of values) {
        const key = String(item);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  }

  distinctValues(field: string, predicate?: StructuredQueryPredicate): readonly string[] {
    const seen = new Set<string>();
    for (const record of this.records) {
      if (!this.matches(record, predicate)) continue;
      const val = resolveField(record, field);
      if (val === undefined || val === null) continue;
      const values = Array.isArray(val) ? val : [val];
      for (const item of values) {
        seen.add(String(item));
      }
    }
    return [...seen].sort();
  }

  listMatchingRecords(
    predicate?: StructuredQueryPredicate,
    options?: { readonly limit?: number; readonly offset?: number },
  ): readonly StructuredMemoryRecord[] {
    const matched = this.records.filter((r) => this.matches(r, predicate));
    const offset = Math.max(0, options?.offset ?? 0);
    if (options?.limit === undefined) {
      return matched.slice(offset);
    }
    const limit = Math.max(0, options.limit);
    return matched.slice(offset, offset + limit);
  }
}

export function createStructuredMemoryTools(
  getRecords: () => readonly StructuredMemoryRecord[] | Promise<readonly StructuredMemoryRecord[]>,
): readonly StructuredMemoryToolDescriptor[] {
  const loadQuery = async () => new StructuredMemoryQuery(await getRecords());

  return [
    {
      name: "filter_by_time_range",
      description: "Filter memory records within an inclusive start/end timestamp window.",
      parameters: {
        type: "object",
        properties: {
          startTime: { type: "string", description: "Inclusive ISO-8601 start timestamp" },
          endTime: { type: "string", description: "Inclusive ISO-8601 end timestamp" },
          category: { type: "string" },
          tag: { type: "string" },
          textContains: { type: "string" },
        },
      },
      async execute(args) {
        const q = await loadQuery();
        const extra: Omit<StructuredQueryPredicate, "startTime" | "endTime"> = {
          ...(typeof args.category === "string" ? { category: args.category } : {}),
          ...(typeof args.tag === "string" ? { tag: args.tag } : {}),
          ...(typeof args.textContains === "string" ? { textContains: args.textContains } : {}),
        };
        return q.filterByTimeRange(
          args.startTime as string | number | undefined,
          args.endTime as string | number | undefined,
          extra,
        );
      },
    },
    {
      name: "count_matching",
      description: "Return the exact count of memory records matching a structured predicate.",
      parameters: {
        type: "object",
        properties: {
          startTime: { type: "string" },
          endTime: { type: "string" },
          category: { type: "string" },
          tag: { type: "string" },
          textContains: { type: "string" },
          fieldFilters: { type: "array" },
        },
      },
      async execute(args) {
        const q = await loadQuery();
        return { count: q.countMatching(args as StructuredQueryPredicate) };
      },
    },
    {
      name: "aggregate_by_field",
      description: "Group and count matching memory records by a top-level or metadata field.",
      parameters: {
        type: "object",
        required: ["field"],
        properties: {
          field: { type: "string" },
          startTime: { type: "string" },
          endTime: { type: "string" },
          category: { type: "string" },
          tag: { type: "string" },
          textContains: { type: "string" },
        },
      },
      async execute(args) {
        const q = await loadQuery();
        return q.aggregateByField(String(args.field), args as StructuredQueryPredicate);
      },
    },
    {
      name: "distinct_values",
      description: "List all unique values of a field across matching memory records.",
      parameters: {
        type: "object",
        required: ["field"],
        properties: {
          field: { type: "string" },
          startTime: { type: "string" },
          endTime: { type: "string" },
          category: { type: "string" },
          tag: { type: "string" },
          textContains: { type: "string" },
        },
      },
      async execute(args) {
        const q = await loadQuery();
        return q.distinctValues(String(args.field), args as StructuredQueryPredicate);
      },
    },
    {
      name: "list_matching_records",
      description: "Exhaustively list memory records matching a structured predicate.",
      parameters: {
        type: "object",
        properties: {
          startTime: { type: "string" },
          endTime: { type: "string" },
          category: { type: "string" },
          tag: { type: "string" },
          textContains: { type: "string" },
          fieldFilters: { type: "array" },
          limit: { type: "number" },
          offset: { type: "number" },
        },
      },
      async execute(args) {
        const q = await loadQuery();
        const opts: { readonly limit?: number; readonly offset?: number } = {
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
        };
        return q.listMatchingRecords(args as StructuredQueryPredicate, opts);
      },
    },
  ];
}
