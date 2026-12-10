import { OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE } from "./browser-error-codes.js";
import type { JsonObject } from "@omega/core";

export const OMEGA_BROWSER_TABLE_AGGREGATE_PROTOCOL = "omega-browser-table-aggregate/v0" as const;
export const OMEGA_BROWSER_DEFAULT_ROW_QUERY_MAX_ROWS = 100;
export const OMEGA_BROWSER_MAX_ROW_QUERY_ROWS = 1_000;

export type BrowserTableColumn = string | number;
export type BrowserTableAggregateOperation = "count" | "sum";
export type BrowserTableAggregateScope = "all_pages" | "current_page";

export interface OmegaBrowserTableRowQueryPredicate extends JsonObject {
  /** Exact visible header text or a zero-based column index. */
  readonly column: BrowserTableColumn;
  /** Normalized-whitespace exact values; values are ORed within this predicate. */
  readonly equalsAny: string[];
  /** Defaults to true. */
  readonly caseSensitive?: boolean;
}

export interface OmegaBrowserTableRowQueryInput extends JsonObject {
  /** Predicates are ANDed in array order. */
  readonly where: OmegaBrowserTableRowQueryPredicate[];
  /** Columns projected in the returned evidence, in this order. */
  readonly select: BrowserTableColumn[];
  /** Global projection cap across all traversed pages. Default 100; maximum 1,000. */
  readonly maxRows?: number;
}

export type OmegaBrowserTableAggregateInput = JsonObject & {
  /** Zero-based index in the current snapshot's visibleTables.items array. Default: 0. */
  readonly tableIndex?: number;
  /** Exact visible header text or a zero-based column index. */
  readonly groupByColumn: BrowserTableColumn;
  /** Required for sum; exact visible header text or a zero-based column index. */
  readonly valueColumn?: BrowserTableColumn;
  readonly operation?: BrowserTableAggregateOperation;
  /** Aggregate every discoverable pagination page by default, or only the current page. */
  readonly scope?: BrowserTableAggregateScope;
  /** Safety ceiling for all-pages traversal. */
  readonly maxPages?: number;
  /** Optional exact row filter and bounded projection evidence. */
  readonly rowQuery?: OmegaBrowserTableRowQueryInput;
};

interface VisibleTable {
  readonly label?: string;
  readonly headers: readonly (readonly string[])[];
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly rowsTruncated: boolean;
  readonly columnsTruncated: boolean;
  readonly cellTextTruncated: boolean;
}

interface VisibleTablesSummary {
  readonly items: readonly VisibleTable[];
  readonly total: number;
  readonly truncated: boolean;
}

/** Credential-safe control metadata used only to detect a period-range selector near the table. */
export interface BrowserTableScopeControl {
  readonly label?: string;
  readonly name?: string;
  readonly id?: string;
  readonly placeholder?: string;
  readonly role?: string;
  readonly type?: string;
}

export interface BrowserTableAggregateSnapshot {
  readonly providerId: string;
  readonly url: string;
  readonly title: string;
  readonly textPreview?: string;
  readonly visibleTables?: VisibleTablesSummary;
  readonly interactiveControls?: { readonly items: readonly BrowserTableScopeControl[] };
}

/** Where the aggregated table sits: "yes" only on conservative recent-window signals, never "no". */
export interface OmegaBrowserTableScopeContext extends JsonObject {
  readonly url: string;
  readonly title: string;
  readonly tableLabel?: string;
  /** The matched period phrase (e.g. "Last 7 days") when one was found near the table. */
  readonly nearbyPeriodText?: string;
  readonly windowed: "yes" | "unknown";
}

export interface OmegaBrowserTableAggregateGroup extends JsonObject {
  readonly key: string;
  readonly value: number;
  readonly rowCount: number;
}

export interface OmegaBrowserTableGroupIdentityCollision extends JsonObject {
  readonly key: string;
  readonly duplicatePartitions: number;
  readonly maxOccurrencesInPartition: number;
  readonly samples: JsonObject[];
}

export interface OmegaBrowserTableGroupIdentityEvidence extends JsonObject {
  readonly assessed: boolean;
  readonly uniqueWithinPartitions: boolean;
  readonly partitionColumn?: JsonObject;
  readonly collisionCount: number;
  readonly collisions: OmegaBrowserTableGroupIdentityCollision[];
  readonly truncated: boolean;
}

export interface OmegaBrowserTableResolvedColumn extends JsonObject {
  readonly index: number;
  readonly header: string;
}

export interface OmegaBrowserTableRowQueryPredicateEvidence extends JsonObject {
  readonly column: OmegaBrowserTableResolvedColumn;
  readonly equalsAny: string[];
  readonly caseSensitive: boolean;
}

export interface OmegaBrowserTableRowQueryEvidence extends JsonObject {
  readonly where: OmegaBrowserTableRowQueryPredicateEvidence[];
  readonly select: OmegaBrowserTableResolvedColumn[];
  readonly maxRows: number;
  readonly rows: string[][];
  readonly matchedRows: number;
  readonly returnedRows: number;
  readonly truncated: boolean;
  /** True when every matching row in the represented source was returned without structural loss. */
  readonly complete: boolean;
}

export interface OmegaBrowserTableAggregateResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_TABLE_AGGREGATE_PROTOCOL;
  readonly providerId: string;
  readonly url: string;
  readonly title: string;
  readonly tableIndex: number;
  readonly tableLabel?: string;
  readonly columns: string[];
  readonly operation: BrowserTableAggregateOperation;
  readonly groupByColumn: JsonObject;
  readonly valueColumn?: JsonObject;
  readonly rowQuery?: OmegaBrowserTableRowQueryEvidence;
  /** Detects display labels that identify multiple rows inside the same visible report interval. */
  readonly groupIdentity: OmegaBrowserTableGroupIdentityEvidence;
  readonly groups: OmegaBrowserTableAggregateGroup[];
  readonly rowsScanned: number;
  readonly totalRows: number;
  readonly ignoredRows: number;
  readonly skippedRows: number;
  /** True when the captured table itself is lossless, independent of page-level pagination. */
  readonly tableComplete: boolean;
  readonly pagesScanned: number;
  readonly pageScope: JsonObject;
  /** Time-scope semantics of the aggregated surface (a windowed dashboard widget is not history). */
  readonly scopeContext: OmegaBrowserTableScopeContext;
  readonly complete: boolean;
  readonly warnings: string[];
}

const MAX_AGGREGATE_GROUPS = 500;
const MAX_IDENTITY_COLLISIONS = 50;
const MAX_IDENTITY_COLLISION_SAMPLES = 4;

interface ResolvedRowQueryPredicate {
  readonly evidence: OmegaBrowserTableRowQueryPredicateEvidence;
  readonly comparableValues: ReadonlySet<string>;
}

interface ResolvedRowQuery {
  readonly where: readonly ResolvedRowQueryPredicate[];
  readonly select: readonly OmegaBrowserTableResolvedColumn[];
  readonly maxRows: number;
}

export function aggregateBrowserTable(
  snapshot: BrowserTableAggregateSnapshot,
  input: OmegaBrowserTableAggregateInput,
): OmegaBrowserTableAggregateResult {
  const tableIndex = integerAtLeast(input.tableIndex, 0, "tableIndex") ?? 0;
  const tables = snapshot.visibleTables;
  if (tables === undefined || tables.items.length === 0) {
    // Zero visible tables is the UNSATISFIABLE case: the document has nothing to aggregate, so no
    // repetition of this call can succeed. Typed, because the completion guard downstream must be
    // able to stop demanding an aggregate rather than send the agent round the same loop — and
    // because it must NOT stop demanding one for the recoverable failures below.
    throw new Error(
      `browser_table_aggregate found no visible table. ${OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE} ` +
      "This page exposes no tabular structure. Take a fresh snapshot if you expected a report or list " +
      "page; if the page genuinely renders its content as prose, an image, or a canvas, read the value " +
      "directly with browser_snapshot or browser_dom_query and cite the visible text you used.",
    );
  }
  const table = tables.items[tableIndex];
  if (table === undefined) {
    throw new Error(
      `browser_table_aggregate tableIndex ${tableIndex} is unavailable; the current snapshot contains ${tables.items.length} visible table(s).`,
    );
  }

  const columns = tableColumns(table);
  const groupByIndex = resolveColumn(input.groupByColumn, columns, "groupByColumn");
  const operation = input.operation ?? "sum";
  const valueIndex = operation === "sum"
    ? resolveRequiredValueColumn(input.valueColumn, columns)
    : undefined;
  const resolvedRowQuery = resolveRowQuery(input.rowQuery, columns);
  const rowsForAggregation = resolvedRowQuery === undefined
    ? table.rows
    : table.rows.filter((row) => rowMatchesQuery(row, resolvedRowQuery));
  const partitionIndex = resolveLikelyPartitionColumn(columns, groupByIndex, valueIndex);
  const groupIdentity = assessGroupIdentity(rowsForAggregation, columns, groupByIndex, valueIndex, partitionIndex);
  const groups = new Map<string, { key: string; value: number; rowCount: number }>();
  let ignoredRows = 0;
  let skippedRows = 0;

  for (const row of rowsForAggregation) {
    if (isNonDataStatusRow(row, groupByIndex, valueIndex)) {
      ignoredRows += 1;
      continue;
    }
    const groupText = normalizedCell(row[groupByIndex]);
    if (groupText.length === 0) {
      skippedRows += 1;
      continue;
    }
    const normalizedKey = groupText.toLocaleLowerCase("en-US");
    const existing = groups.get(normalizedKey) ?? { key: groupText, value: 0, rowCount: 0 };
    if (operation === "sum") {
      const numeric = parseTableNumber(row[valueIndex!]);
      if (numeric === undefined) {
        skippedRows += 1;
        continue;
      }
      existing.value += numeric;
    } else {
      existing.value += 1;
    }
    existing.rowCount += 1;
    groups.set(normalizedKey, existing);
  }

  const allGroups = [...groups.values()]
    .sort((left, right) => right.value - left.value || left.key.localeCompare(right.key, "en-US"));
  const groupsTruncated = allGroups.length > MAX_AGGREGATE_GROUPS;
  const pageScope = detectPageScope(snapshot.textPreview, table.rows.length, table.totalRows);
  const rowQuery = resolvedRowQuery === undefined
    ? undefined
    : rowQueryEvidence(resolvedRowQuery, rowsForAggregation, table);
  const tableComplete = !table.rowsTruncated &&
    !table.columnsTruncated &&
    !table.cellTextTruncated &&
    skippedRows === 0 &&
    !groupsTruncated;
  const warnings: string[] = [];
  if (table.rowsTruncated) warnings.push(`Only ${table.rows.length} of ${table.totalRows} visible rows were available.`);
  if (table.columnsTruncated) warnings.push("One or more table columns were omitted.");
  if (table.cellTextTruncated) warnings.push("One or more table cells were text-truncated.");
  if (ignoredRows > 0) warnings.push(`${ignoredRows} explicit non-data/status row(s) were ignored.`);
  if (skippedRows > 0) warnings.push(`${skippedRows} row(s) had a missing group or non-numeric sum value.`);
  if (groupsTruncated) warnings.push(`Only the first ${MAX_AGGREGATE_GROUPS} aggregate groups are returned.`);
  if (rowQuery?.truncated === true) {
    warnings.push(
      `rowQuery matched ${rowQuery.matchedRows} row(s), but only ${rowQuery.returnedRows} projected row(s) were returned under maxRows=${rowQuery.maxRows}.`,
    );
  }
  if (!groupIdentity.uniqueWithinPartitions) {
    const partitionHeader = typeof groupIdentity.partitionColumn?.["header"] === "string"
      ? groupIdentity.partitionColumn["header"]
      : "report interval";
    warnings.push(
      `${groupIdentity.collisionCount} displayed group label(s) occur more than once within the same ${partitionHeader} partition; text-only aggregation may merge distinct records. Resolve those labels with a stable record identifier before making entity-level conclusions.`,
    );
  }
  const groupHeader = columns[groupByIndex] ?? `column ${groupByIndex}`;
  if (!likelyStableIdentifierHeader(groupHeader)) {
    warnings.push(
      `The group column "${groupHeader}" is a display label, not a demonstrated stable record identifier. For who/which entity questions, retain this candidate set, compare it with the most relevant complete report/list, and resolve only conflicting labels by a stable ID, email, account key, or per-record history.`,
    );
  }
  if (!pageScope.complete) warnings.push(pageScope.warning);
  const scopeContext = deriveBrowserTableScopeContext(snapshot, table.label);
  if (scopeContext.windowed === "yes") warnings.push(windowedScopeWarning(scopeContext));

  return {
    protocol: OMEGA_BROWSER_TABLE_AGGREGATE_PROTOCOL,
    providerId: snapshot.providerId,
    url: snapshot.url,
    title: snapshot.title,
    tableIndex,
    ...(table.label !== undefined ? { tableLabel: table.label } : {}),
    columns,
    operation,
    groupByColumn: { index: groupByIndex, header: columns[groupByIndex] ?? `column ${groupByIndex}` },
    ...(valueIndex !== undefined
      ? { valueColumn: { index: valueIndex, header: columns[valueIndex] ?? `column ${valueIndex}` } }
      : {}),
    ...(rowQuery !== undefined ? { rowQuery } : {}),
    groupIdentity,
    groups: allGroups.slice(0, MAX_AGGREGATE_GROUPS),
    rowsScanned: table.rows.length,
    totalRows: table.totalRows,
    ignoredRows,
    skippedRows,
    tableComplete,
    pagesScanned: 1,
    pageScope: { mode: "current_page", ...pageScope.evidence },
    scopeContext,
    complete: tableComplete && pageScope.complete,
    warnings,
  };
}

export function mergeBrowserTableAggregateResults(
  results: readonly OmegaBrowserTableAggregateResult[],
  pageScope: JsonObject,
  requestedComplete: boolean,
  extraWarnings: readonly string[] = [],
): OmegaBrowserTableAggregateResult {
  const first = results[0];
  const last = results.at(-1);
  if (first === undefined || last === undefined) {
    throw new Error("Cannot merge an empty browser table aggregate result set.");
  }
  for (const result of results.slice(1)) {
    if (
      result.operation !== first.operation ||
      JSON.stringify(result.columns) !== JSON.stringify(first.columns) ||
      JSON.stringify(result.groupByColumn) !== JSON.stringify(first.groupByColumn) ||
      JSON.stringify(result.valueColumn) !== JSON.stringify(first.valueColumn) ||
      rowQueryConfiguration(result.rowQuery) !== rowQueryConfiguration(first.rowQuery)
    ) {
      throw new Error("Cannot merge paginated browser tables whose columns, aggregation keys, or rowQuery changed between pages.");
    }
  }

  const mergedGroups = new Map<string, { key: string; value: number; rowCount: number }>();
  for (const result of results) {
    for (const group of result.groups) {
      const normalizedKey = group.key.toLocaleLowerCase("en-US");
      const merged = mergedGroups.get(normalizedKey) ?? { key: group.key, value: 0, rowCount: 0 };
      merged.value += group.value;
      merged.rowCount += group.rowCount;
      mergedGroups.set(normalizedKey, merged);
    }
  }
  const allGroups = [...mergedGroups.values()]
    .sort((left, right) => right.value - left.value || left.key.localeCompare(right.key, "en-US"));
  const groupsTruncated = allGroups.length > MAX_AGGREGATE_GROUPS;
  const ignoredRows = results.reduce((sum, result) => sum + result.ignoredRows, 0);
  const skippedRows = results.reduce((sum, result) => sum + result.skippedRows, 0);
  const tableComplete = results.every((result) => result.tableComplete) && !groupsTruncated;
  const groupIdentity = mergeGroupIdentity(results.map((result) => result.groupIdentity));
  const rowQuery = mergeRowQueryEvidence(results, requestedComplete);
  const warnings = [...new Set([
    ...results.flatMap((result) => result.warnings).filter((warning) =>
      !warning.startsWith("The page reports more records/pages") &&
      !warning.startsWith("rowQuery matched ") &&
      !/explicit non-data\/status row\(s\) were ignored/u.test(warning) &&
      !/row\(s\) had a missing group or non-numeric sum value/u.test(warning)
    ),
    ...(ignoredRows > 0 ? [`${ignoredRows} explicit non-data/status row(s) were ignored across all pages.`] : []),
    ...(skippedRows > 0 ? [`${skippedRows} row(s) had a missing group or non-numeric sum value across all pages.`] : []),
    ...(groupsTruncated ? [`Only the first ${MAX_AGGREGATE_GROUPS} aggregate groups are returned.`] : []),
    ...(rowQuery?.truncated === true
      ? [`rowQuery matched ${rowQuery.matchedRows} row(s) across all pages, but only ${rowQuery.returnedRows} projected row(s) were returned under the global maxRows=${rowQuery.maxRows} cap.`]
      : []),
    ...extraWarnings,
  ])];
  const aggregateComplete = requestedComplete && tableComplete;
  const complete = aggregateComplete;

  return {
    protocol: OMEGA_BROWSER_TABLE_AGGREGATE_PROTOCOL,
    providerId: last.providerId,
    url: last.url,
    title: last.title,
    tableIndex: first.tableIndex,
    ...(first.tableLabel !== undefined ? { tableLabel: first.tableLabel } : {}),
    columns: first.columns,
    operation: first.operation,
    groupByColumn: first.groupByColumn,
    ...(first.valueColumn !== undefined ? { valueColumn: first.valueColumn } : {}),
    ...(rowQuery !== undefined ? { rowQuery } : {}),
    groupIdentity,
    groups: allGroups.slice(0, MAX_AGGREGATE_GROUPS),
    rowsScanned: results.reduce((sum, result) => sum + result.rowsScanned, 0),
    totalRows: results.reduce((sum, result) => sum + result.totalRows, 0),
    ignoredRows,
    skippedRows,
    tableComplete,
    pagesScanned: results.length,
    pageScope: { ...pageScope, complete: aggregateComplete },
    scopeContext: mergeScopeContext(results),
    complete,
    warnings,
  };
}

function resolveRowQuery(
  input: OmegaBrowserTableRowQueryInput | undefined,
  columns: readonly string[],
): ResolvedRowQuery | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("browser_table_aggregate rowQuery must be an object.");
  }
  if (!Array.isArray(input.where) || input.where.length === 0) {
    throw new Error("browser_table_aggregate rowQuery.where must contain at least one predicate.");
  }
  if (!Array.isArray(input.select) || input.select.length === 0) {
    throw new Error("browser_table_aggregate rowQuery.select must contain at least one column.");
  }

  const where = input.where.map((predicate, predicateIndex): ResolvedRowQueryPredicate => {
    if (typeof predicate !== "object" || predicate === null || Array.isArray(predicate)) {
      throw new Error(`browser_table_aggregate rowQuery.where[${predicateIndex}] must be an object.`);
    }
    const column = rowQueryColumn(predicate.column, `rowQuery.where[${predicateIndex}].column`);
    if (!Array.isArray(predicate.equalsAny) || predicate.equalsAny.length === 0) {
      throw new Error(`browser_table_aggregate rowQuery.where[${predicateIndex}].equalsAny must contain at least one string.`);
    }
    if (predicate.equalsAny.some((value) => typeof value !== "string")) {
      throw new Error(`browser_table_aggregate rowQuery.where[${predicateIndex}].equalsAny must contain only strings.`);
    }
    if (predicate.caseSensitive !== undefined && typeof predicate.caseSensitive !== "boolean") {
      throw new Error(`browser_table_aggregate rowQuery.where[${predicateIndex}].caseSensitive must be a boolean.`);
    }
    const caseSensitive = predicate.caseSensitive ?? true;
    const equalsAny = predicate.equalsAny.map((value) => normalizedCell(value));
    const columnIndex = resolveColumn(column, columns, `rowQuery.where[${predicateIndex}].column`);
    const resolvedColumn = resolvedColumnEvidence(columnIndex, columns);
    return {
      evidence: { column: resolvedColumn, equalsAny, caseSensitive },
      comparableValues: new Set(equalsAny.map((value) => comparableQueryValue(value, caseSensitive))),
    };
  });
  const select = input.select.map((value, selectIndex) => {
    const column = rowQueryColumn(value, `rowQuery.select[${selectIndex}]`);
    return resolvedColumnEvidence(resolveColumn(column, columns, `rowQuery.select[${selectIndex}]`), columns);
  });
  const maxRows = input.maxRows ?? OMEGA_BROWSER_DEFAULT_ROW_QUERY_MAX_ROWS;
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > OMEGA_BROWSER_MAX_ROW_QUERY_ROWS) {
    throw new Error(
      `browser_table_aggregate rowQuery.maxRows must be an integer between 1 and ${OMEGA_BROWSER_MAX_ROW_QUERY_ROWS}.`,
    );
  }
  return { where, select, maxRows };
}

function rowQueryColumn(value: unknown, field: string): BrowserTableColumn {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`browser_table_aggregate ${field} must name a visible header or provide a zero-based column index.`);
  }
  return value;
}

function resolvedColumnEvidence(index: number, columns: readonly string[]): OmegaBrowserTableResolvedColumn {
  return { index, header: columns[index] ?? `column ${index}` };
}

function rowMatchesQuery(row: readonly string[], query: ResolvedRowQuery): boolean {
  return query.where.every(({ evidence, comparableValues }) => {
    const value = normalizedCell(row[evidence.column.index]);
    return comparableValues.has(comparableQueryValue(value, evidence.caseSensitive));
  });
}

function comparableQueryValue(value: string, caseSensitive: boolean): string {
  return caseSensitive ? value : value.toLocaleLowerCase("en-US");
}

function rowQueryEvidence(
  query: ResolvedRowQuery,
  matchedRows: readonly (readonly string[])[],
  table: VisibleTable,
): OmegaBrowserTableRowQueryEvidence {
  const rows = matchedRows.slice(0, query.maxRows).map((row) =>
    query.select.map((column) => normalizedCell(row[column.index]))
  );
  const truncated = matchedRows.length > rows.length;
  return {
    where: query.where.map((predicate) => predicate.evidence),
    select: [...query.select],
    maxRows: query.maxRows,
    rows,
    matchedRows: matchedRows.length,
    returnedRows: rows.length,
    truncated,
    complete: !table.rowsTruncated && !table.columnsTruncated && !table.cellTextTruncated && !truncated,
  };
}

function rowQueryConfiguration(value: OmegaBrowserTableRowQueryEvidence | undefined): string {
  return JSON.stringify(value === undefined
    ? null
    : { where: value.where, select: value.select, maxRows: value.maxRows });
}

function mergeRowQueryEvidence(
  results: readonly OmegaBrowserTableAggregateResult[],
  requestedComplete: boolean,
): OmegaBrowserTableRowQueryEvidence | undefined {
  const evidence = results.map((result) => result.rowQuery);
  const first = evidence[0];
  if (first === undefined) return undefined;
  if (evidence.some((item) => item === undefined)) {
    throw new Error("Cannot merge paginated browser tables whose rowQuery changed between pages.");
  }

  const rows: string[][] = [];
  for (const item of evidence as OmegaBrowserTableRowQueryEvidence[]) {
    const remaining = first.maxRows - rows.length;
    if (remaining <= 0) break;
    rows.push(...item.rows.slice(0, remaining).map((row) => [...row]));
  }
  const matchedRows = (evidence as OmegaBrowserTableRowQueryEvidence[])
    .reduce((sum, item) => sum + item.matchedRows, 0);
  const truncated = matchedRows > rows.length;
  return {
    where: first.where,
    select: first.select,
    maxRows: first.maxRows,
    rows,
    matchedRows,
    returnedRows: rows.length,
    truncated,
    complete: requestedComplete && evidence.every((item) => item?.complete === true) && !truncated,
  };
}

function likelyStableIdentifierHeader(header: string): boolean {
  return /\b(?:id|uuid|guid|e-?mail|user\s*name|account\s*(?:no\.?|number)|phone\s*(?:no\.?|number)|sku)\b/iu.test(header);
}

function resolveLikelyPartitionColumn(
  columns: readonly string[],
  groupByIndex: number,
  valueIndex: number | undefined,
): number | undefined {
  for (let index = 0; index < columns.length; index += 1) {
    if (index === groupByIndex || index === valueIndex) continue;
    const header = normalizeHeader(columns[index] ?? "");
    if (/^(?:interval|period|date|day|week|month|quarter|year|time)\b/iu.test(header)) return index;
  }
  return undefined;
}

function assessGroupIdentity(
  rows: readonly (readonly string[])[],
  columns: readonly string[],
  groupByIndex: number,
  valueIndex: number | undefined,
  partitionIndex: number | undefined,
): OmegaBrowserTableGroupIdentityEvidence {
  if (partitionIndex === undefined) {
    return {
      assessed: false,
      uniqueWithinPartitions: true,
      collisionCount: 0,
      collisions: [],
      truncated: false,
    };
  }

  const groups = new Map<string, {
    key: string;
    partitions: Map<string, { key: string; values: number[]; occurrences: number }>;
  }>();
  for (const row of rows) {
    if (isNonDataStatusRow(row, groupByIndex, valueIndex)) continue;
    const key = normalizedCell(row[groupByIndex]);
    const partition = normalizedCell(row[partitionIndex]);
    if (key.length === 0 || partition.length === 0) continue;
    const normalizedKey = key.toLocaleLowerCase("en-US");
    const normalizedPartition = partition.toLocaleLowerCase("en-US");
    const group = groups.get(normalizedKey) ?? { key, partitions: new Map() };
    const existing = group.partitions.get(normalizedPartition) ?? {
      key: partition,
      values: [],
      occurrences: 0,
    };
    existing.occurrences += 1;
    if (valueIndex !== undefined) {
      const value = parseTableNumber(row[valueIndex]);
      if (value !== undefined) existing.values.push(value);
    }
    group.partitions.set(normalizedPartition, existing);
    groups.set(normalizedKey, group);
  }

  const allCollisions: OmegaBrowserTableGroupIdentityCollision[] = [];
  for (const group of groups.values()) {
    const duplicates = [...group.partitions.values()].filter((partition) => partition.occurrences > 1);
    if (duplicates.length === 0) continue;
    allCollisions.push({
      key: group.key,
      duplicatePartitions: duplicates.length,
      maxOccurrencesInPartition: Math.max(...duplicates.map((partition) => partition.occurrences)),
      samples: duplicates.slice(0, MAX_IDENTITY_COLLISION_SAMPLES).map((partition) => ({
        partition: partition.key,
        occurrences: partition.occurrences,
        ...(partition.values.length > 0 ? { values: partition.values } : {}),
      })),
    });
  }
  allCollisions.sort((left, right) => left.key.localeCompare(right.key, "en-US"));
  return {
    assessed: true,
    uniqueWithinPartitions: allCollisions.length === 0,
    partitionColumn: {
      index: partitionIndex,
      header: columns[partitionIndex] ?? `column ${partitionIndex}`,
    },
    collisionCount: allCollisions.length,
    collisions: allCollisions.slice(0, MAX_IDENTITY_COLLISIONS),
    truncated: allCollisions.length > MAX_IDENTITY_COLLISIONS,
  };
}

function mergeGroupIdentity(
  evidence: readonly OmegaBrowserTableGroupIdentityEvidence[],
): OmegaBrowserTableGroupIdentityEvidence {
  const assessed = evidence.filter((item) => item.assessed);
  if (assessed.length === 0) {
    return {
      assessed: false,
      uniqueWithinPartitions: true,
      collisionCount: 0,
      collisions: [],
      truncated: false,
    };
  }
  const collisions = new Map<string, OmegaBrowserTableGroupIdentityCollision>();
  for (const item of assessed) {
    for (const collision of item.collisions) {
      const normalizedKey = collision.key.toLocaleLowerCase("en-US");
      const existing = collisions.get(normalizedKey);
      if (existing === undefined) {
        collisions.set(normalizedKey, collision);
        continue;
      }
      collisions.set(normalizedKey, {
        key: existing.key,
        duplicatePartitions: existing.duplicatePartitions + collision.duplicatePartitions,
        maxOccurrencesInPartition: Math.max(existing.maxOccurrencesInPartition, collision.maxOccurrencesInPartition),
        samples: [...existing.samples, ...collision.samples].slice(0, MAX_IDENTITY_COLLISION_SAMPLES),
      });
    }
  }
  const allCollisions = [...collisions.values()]
    .sort((left, right) => left.key.localeCompare(right.key, "en-US"));
  const collisionCount = Math.max(
    allCollisions.length,
    ...assessed.map((item) => item.collisionCount),
  );
  return {
    assessed: true,
    uniqueWithinPartitions: assessed.every((item) => item.uniqueWithinPartitions),
    ...(assessed[0]?.partitionColumn !== undefined ? { partitionColumn: assessed[0].partitionColumn } : {}),
    collisionCount,
    collisions: allCollisions.slice(0, MAX_IDENTITY_COLLISIONS),
    truncated: assessed.some((item) => item.truncated) || allCollisions.length > MAX_IDENTITY_COLLISIONS,
  };
}

function isNonDataStatusRow(
  row: readonly string[],
  groupByIndex: number,
  valueIndex: number | undefined,
): boolean {
  const text = row.map((cell) => normalizedCell(cell)).filter(Boolean).join(" ");
  const explicitStatus = /\b(?:can(?:not|'t)|no)\b[^.]{0,80}\b(?:data|records?|results?|rows?)\b/iu.test(text) ||
    /\b(?:no data|no records?|no results?|empty period)\b/iu.test(text);
  if (!explicitStatus) return false;
  if (valueIndex === undefined) return true;
  return normalizedCell(row[groupByIndex]).length === 0 || parseTableNumber(row[valueIndex]) === undefined;
}

const TABLE_RECENT_PERIOD_PATTERN =
  /\b(?:last|past)\s+\d+\s+(?:day|week|month|year)s?\b|\btoday\b|\byesterday\b|\bthis\s+(?:week|month|year)\b/iu;
const PERIOD_SELECTOR_LABEL_PATTERN = /\bperiod\b|\b(?:date|time)\s*range\b/iu;
const MAX_NEARBY_PERIOD_TEXT_CHARS = 120;
const NEARBY_PERIOD_TEXT_RADIUS = 160;

export function deriveBrowserTableScopeContext(
  snapshot: BrowserTableAggregateSnapshot,
  tableLabel: string | undefined,
): OmegaBrowserTableScopeContext {
  const label = tableLabel === undefined ? undefined : normalizedCell(tableLabel);
  const periodText = labelPeriodText(label) ??
    nearbyPeriodText(snapshot.textPreview, label) ??
    periodSelectorText(snapshot.interactiveControls);
  const windowed = periodText !== undefined || dashboardUrlPath(snapshot.url) ? "yes" : "unknown";
  return {
    url: snapshot.url,
    title: snapshot.title,
    ...(label !== undefined && label.length > 0 ? { tableLabel: label } : {}),
    ...(periodText !== undefined ? { nearbyPeriodText: periodText } : {}),
    windowed,
  };
}

function windowedScopeWarning(scope: OmegaBrowserTableScopeContext): string {
  const evidence = scope.nearbyPeriodText !== undefined ? ` ("${scope.nearbyPeriodText}")` : "";
  return `This table appears to cover a limited recent time window${evidence}, not the entire history; ` +
    "do not treat its aggregates as lifetime or all-time totals.";
}

function mergeScopeContext(results: readonly OmegaBrowserTableAggregateResult[]): OmegaBrowserTableScopeContext {
  const first = results[0]!.scopeContext;
  const windowed = results.some((result) => result.scopeContext.windowed === "yes") ? "yes" as const : "unknown" as const;
  const periodText = results
    .map((result) => result.scopeContext.nearbyPeriodText)
    .find((value) => value !== undefined);
  return {
    url: first.url,
    title: first.title,
    ...(first.tableLabel !== undefined ? { tableLabel: first.tableLabel } : {}),
    ...(periodText !== undefined ? { nearbyPeriodText: periodText } : {}),
    windowed,
  };
}

function dashboardUrlPath(url: string): boolean {
  try {
    return new URL(url).pathname.toLocaleLowerCase("en-US").includes("/dashboard");
  } catch {
    return /\/dashboard\b/iu.test(url.split(/[?#]/u, 1)[0] ?? "");
  }
}

function labelPeriodText(label: string | undefined): string | undefined {
  if (label === undefined || label.length === 0) return undefined;
  return boundedPeriodText(TABLE_RECENT_PERIOD_PATTERN.exec(label)?.[0]);
}

function nearbyPeriodText(textPreview: string | undefined, label: string | undefined): string | undefined {
  // Without a label the table cannot be located inside the page text, and page-wide period
  // phrases would over-claim; only text around the labeled table is inspected.
  if (textPreview === undefined || label === undefined || label.length === 0) return undefined;
  const text = textPreview.replace(/\s+/gu, " ");
  const labelIndex = text.toLocaleLowerCase("en-US").indexOf(label.toLocaleLowerCase("en-US"));
  if (labelIndex < 0) return undefined;
  const window = text.slice(
    Math.max(0, labelIndex - NEARBY_PERIOD_TEXT_RADIUS),
    labelIndex + label.length + NEARBY_PERIOD_TEXT_RADIUS,
  );
  return boundedPeriodText(TABLE_RECENT_PERIOD_PATTERN.exec(window)?.[0]);
}

function periodSelectorText(
  controls: BrowserTableAggregateSnapshot["interactiveControls"],
): string | undefined {
  for (const control of controls?.items ?? []) {
    const selectLike = control.role === "combobox" || control.role === "listbox" ||
      (control.type !== undefined && control.type.startsWith("select"));
    if (!selectLike) continue;
    for (const candidate of [control.label, control.name, control.placeholder, control.id]) {
      if (candidate === undefined) continue;
      const text = normalizedCell(candidate.replace(/[_-]+/gu, " "));
      const matched = TABLE_RECENT_PERIOD_PATTERN.exec(text)?.[0] ??
        (PERIOD_SELECTOR_LABEL_PATTERN.test(text) ? text : undefined);
      if (matched !== undefined) return boundedPeriodText(matched);
    }
  }
  return undefined;
}

function boundedPeriodText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = normalizedCell(value);
  if (normalized.length === 0) return undefined;
  // A cut text ends in an ellipsis, so a cut inside a remembered value is still recognised and masked.
  return normalized.length > MAX_NEARBY_PERIOD_TEXT_CHARS ? `${normalized.slice(0, MAX_NEARBY_PERIOD_TEXT_CHARS - 3)}...` : normalized;
}

function detectPageScope(
  textPreview: string | undefined,
  rowsScanned: number,
  tableTotalRows: number,
): { readonly complete: boolean; readonly evidence: JsonObject; readonly warning: string } {
  const text = textPreview?.replace(/\s+/gu, " ") ?? "";
  const rangeMatch = /\b(\d[\d,]*)\s*-\s*(\d[\d,]*)\s+of\s+(\d[\d,]*)\b/iu.exec(text);
  const pageMatch = /\bpage\s+(\d[\d,]*)\s+of\s+(\d[\d,]*)\b/iu.exec(text);
  const recordsMatch = /\b(\d[\d,]*)\s+records?\s+found\b/iu.exec(text);
  const rangeStart = parsedInteger(rangeMatch?.[1]);
  const rangeEnd = parsedInteger(rangeMatch?.[2]);
  const rangeTotal = parsedInteger(rangeMatch?.[3]);
  const page = parsedInteger(pageMatch?.[1]);
  const pages = parsedInteger(pageMatch?.[2]);
  const recordTotal = parsedInteger(recordsMatch?.[1]);
  const datasetTotal = Math.max(rangeTotal ?? 0, recordTotal ?? 0);
  const representedRows = Math.max(rowsScanned, tableTotalRows);
  const incomplete = datasetTotal > representedRows || (pages ?? 1) > 1 || (rangeEnd ?? datasetTotal) < datasetTotal;
  const evidence: JsonObject = {
    complete: !incomplete,
    rowsRepresented: representedRows,
    ...(datasetTotal > 0 ? { datasetRowsReported: datasetTotal } : {}),
    ...(rangeStart !== undefined && rangeEnd !== undefined
      ? { visibleRange: { start: rangeStart, end: rangeEnd } }
      : {}),
    ...(page !== undefined && pages !== undefined ? { page, pages } : {}),
    indicatorFound: rangeMatch !== null || pageMatch !== null || recordsMatch !== null,
  };
  return {
    complete: !incomplete,
    evidence,
    warning: incomplete
      ? `The page reports more records/pages than the ${representedRows} table row(s) aggregated; paginate or use a complete report/export.`
      : "",
  };
}

function resolveRequiredValueColumn(
  value: BrowserTableColumn | undefined,
  columns: readonly string[],
): number {
  if (value === undefined) {
    throw new Error("browser_table_aggregate operation=sum requires valueColumn.");
  }
  return resolveColumn(value, columns, "valueColumn");
}

function resolveColumn(value: BrowserTableColumn, columns: readonly string[], field: string): number {
  if (typeof value === "number") {
    const index = integerAtLeast(value, 0, field);
    if (index === undefined || index >= columns.length) {
      throw new Error(`${field} index ${String(value)} is outside the available columns: ${columnDiagnostic(columns)}.`);
    }
    return index;
  }
  const needle = normalizeHeader(value);
  if (needle.length === 0) throw new Error(`${field} must name a visible header or provide a zero-based column index.`);
  const exact = columns
    .map((column, index) => ({ index, normalized: normalizeHeader(column) }))
    .filter((candidate) => candidate.normalized === needle);
  if (exact.length === 1) return exact[0]!.index;
  const partial = columns
    .map((column, index) => ({ index, normalized: normalizeHeader(column) }))
    .filter((candidate) => candidate.normalized.includes(needle) || needle.includes(candidate.normalized));
  if (partial.length === 1) return partial[0]!.index;
  const reason = exact.length > 1 || partial.length > 1 ? "is ambiguous" : "was not found";
  throw new Error(`${field} ${JSON.stringify(value)} ${reason}; available columns: ${columnDiagnostic(columns)}.`);
}

function tableColumns(table: VisibleTable): string[] {
  const width = Math.max(
    0,
    ...table.headers.map((row) => row.length),
    ...table.rows.slice(0, 20).map((row) => row.length),
  );
  return Array.from({ length: width }, (_, columnIndex) => {
    const pieces = table.headers
      .map((row) => normalizedCell(row[columnIndex]))
      .filter((piece, index, all) => piece.length > 0 && all.indexOf(piece) === index);
    return pieces.length > 0 ? pieces.join(" / ") : `column ${columnIndex}`;
  });
}

function parseTableNumber(value: string | undefined): number | undefined {
  const text = normalizedCell(value);
  if (text.length === 0) return undefined;
  const negative = /^\(.*\)$/u.test(text);
  const unwrapped = negative ? text.slice(1, -1) : text;
  const withSeparators = unwrapped
    .replace(/[\u0024\u20ac\u00a3\u00a5\u20b9%\s]/gu, "")
    .replace(/[\u2212\u2013\u2014]/gu, "-");
  const normalized = normalizeLocaleNumber(withSeparators);
  if (normalized === undefined) return undefined;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(normalized)) return undefined;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return undefined;
  return negative ? -Math.abs(parsed) : parsed;
}

function normalizeLocaleNumber(value: string): string | undefined {
  const sign = /^[+-]/u.test(value) ? value[0]! : "";
  const body = sign.length > 0 ? value.slice(1) : value;
  if (!/[,.]/u.test(body)) return /^\d+$/u.test(body) ? `${sign}${body}` : undefined;

  const comma = body.lastIndexOf(",");
  const dot = body.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    const decimal = comma > dot ? "," : ".";
    const thousands = decimal === "," ? "." : ",";
    const decimalIndex = body.lastIndexOf(decimal);
    const integer = body.slice(0, decimalIndex);
    const fraction = body.slice(decimalIndex + 1);
    if (!/^\d+$/u.test(fraction) || !validGroupedInteger(integer, thousands)) return undefined;
    return `${sign}${integer.split(thousands).join("")}.${fraction}`;
  }

  if (comma >= 0) {
    const commaCount = (body.match(/,/gu) ?? []).length;
    if (commaCount > 1 && /^\d{1,3}(?:,\d{3})+$/u.test(body)) return `${sign}${body.replace(/,/gu, "")}`;
    if (/^\d+,\d{1,2}$/u.test(body)) return `${sign}${body.replace(",", ".")}`;
    return undefined;
  }

  if ((body.match(/\./gu) ?? []).length > 1) {
    return /^\d{1,3}(?:\.\d{3})+$/u.test(body) ? `${sign}${body.replace(/\./gu, "")}` : undefined;
  }
  if (/^\d+\.\d{3}$/u.test(body) && !/^0\./u.test(body)) return undefined;
  return /^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(body) ? `${sign}${body}` : undefined;
}

function validGroupedInteger(value: string, separator: string): boolean {
  if (/^\d+$/u.test(value)) return true;
  const escaped = separator === "." ? "\\." : separator;
  return new RegExp(`^\\d{1,3}(?:${escaped}\\d{3})+$`, "u").test(value);
}

function normalizedCell(value: string | undefined): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

function normalizeHeader(value: string): string {
  return value.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLocaleLowerCase("en-US");
}

function columnDiagnostic(columns: readonly string[]): string {
  const text = columns.map((column, index) => `${index}=${JSON.stringify(column)}`).join(", ");
  // A cut text ends in an ellipsis, so a cut inside a remembered value is still recognised and masked.
  return text.length > 2_000 ? `${text.slice(0, 1_997)}...` : text;
}

function integerAtLeast(value: number | undefined, minimum: number, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${field} must be an integer greater than or equal to ${minimum}.`);
  }
  return value;
}

function parsedInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value.replace(/,/gu, ""));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}
