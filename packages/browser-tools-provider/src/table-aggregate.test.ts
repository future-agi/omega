import { describe, expect, it } from "vitest";
import {
  aggregateBrowserTable,
  mergeBrowserTableAggregateResults,
  type BrowserTableAggregateSnapshot,
} from "./table-aggregate.js";
import { OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE } from "./browser-error-codes.js";

describe("aggregateBrowserTable", () => {
  it("sums repeated identities across structured report rows", () => {
    const result = aggregateBrowserTable(snapshot([
      ["2025-01", "Alice", "1"],
      ["2025-02", "Bob", "3"],
      ["2025-03", "Alice", "1"],
    ]), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      operation: "sum",
    });

    expect(result).toMatchObject({
      complete: true,
      rowsScanned: 3,
      totalRows: 3,
      skippedRows: 0,
      groups: [
        { key: "Bob", value: 3, rowCount: 1 },
        { key: "Alice", value: 2, rowCount: 2 },
      ],
    });
    expect(result.warnings).toContain(
      'The group column "Customer" is a display label, not a demonstrated stable record identifier. For who/which entity questions, retain this candidate set, compare it with the most relevant complete report/list, and resolve only conflicting labels by a stable ID, email, account key, or per-record history.',
    );
  });

  it("surfaces same-label rows inside one report period instead of hiding an identity collision", () => {
    const result = aggregateBrowserTable(snapshot([
      ["2022", "Jane Smith", "2"],
      ["2022", "Jane Smith", "8"],
      ["2023", "Jane Smith", "1"],
      ["2022", "Lisa Kim", "2"],
    ]), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      operation: "sum",
    });

    expect(result).toMatchObject({
      complete: true,
      groupIdentity: {
        assessed: true,
        uniqueWithinPartitions: false,
        collisionCount: 1,
        partitionColumn: { index: 0, header: "Period" },
        collisions: [{
          key: "Jane Smith",
          duplicatePartitions: 1,
          maxOccurrencesInPartition: 2,
          samples: [{ partition: "2022", occurrences: 2, values: [2, 8] }],
        }],
      },
      groups: [
        { key: "Jane Smith", value: 11, rowCount: 3 },
        { key: "Lisa Kim", value: 2, rowCount: 1 },
      ],
    });
    expect(result.warnings).toContain(
      "1 displayed group label(s) occur more than once within the same Period partition; text-only aggregation may merge distinct records. Resolve those labels with a stable record identifier before making entity-level conclusions.",
    );
  });

  it("filters before aggregation and projects distinct IDs and emails for duplicate labels", () => {
    const result = aggregateBrowserTable(snapshot([
      ["2025", "  Alex   Kim ", "acct-1", "alex.one@example.test", " Active ", "2"],
      ["2025", "Alex Kim", "acct-2", "alex.two@example.test", "ENABLED", "3"],
      ["2025", "Alex Kim", "acct-3", "alex.three@example.test", "inactive", "5"],
      ["2025", "alex kim", "acct-4", "alex.lower@example.test", "active", "7"],
    ], {
      headers: ["Period", "Customer", "Account ID", "Email", "Status", "Orders"],
    }), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      rowQuery: {
        where: [
          { column: "Customer", equalsAny: [" Alex   Kim "] },
          { column: "Status", equalsAny: [" active ", "enabled"], caseSensitive: false },
        ],
        select: [2, "Email"],
      },
    });

    expect(result).toMatchObject({
      complete: true,
      rowsScanned: 4,
      skippedRows: 0,
      groups: [{ key: "Alex Kim", value: 5, rowCount: 2 }],
      rowQuery: {
        where: [
          {
            column: { index: 1, header: "Customer" },
            equalsAny: ["Alex Kim"],
            caseSensitive: true,
          },
          {
            column: { index: 4, header: "Status" },
            equalsAny: ["active", "enabled"],
            caseSensitive: false,
          },
        ],
        select: [
          { index: 2, header: "Account ID" },
          { index: 3, header: "Email" },
        ],
        rows: [
          ["acct-1", "alex.one@example.test"],
          ["acct-2", "alex.two@example.test"],
        ],
        matchedRows: 2,
        returnedRows: 2,
        truncated: false,
        complete: true,
      },
    });
  });

  it("caps only projected evidence while aggregating every matched row", () => {
    const result = aggregateBrowserTable(snapshot([
      ["2025", "Alex", "acct-1", "1"],
      ["2025", "Alex", "acct-2", "2"],
      ["2025", "Alex", "acct-3", "3"],
      ["2025", "Bob", "acct-4", "not-a-number"],
    ], { headers: ["Period", "Customer", "Account ID", "Orders"] }), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      rowQuery: {
        where: [{ column: "Customer", equalsAny: ["Alex"] }],
        select: ["Account ID"],
        maxRows: 2,
      },
    });

    expect(result).toMatchObject({
      complete: true,
      tableComplete: true,
      rowsScanned: 4,
      skippedRows: 0,
      groups: [{ key: "Alex", value: 6, rowCount: 3 }],
      rowQuery: {
        maxRows: 2,
        rows: [["acct-1"], ["acct-2"]],
        matchedRows: 3,
        returnedRows: 2,
        truncated: true,
        complete: false,
      },
    });
  });

  it("counts rows by a zero-based column and reports incomplete source evidence", () => {
    const source = snapshot([
      ["2025-01", "Alice", "1"],
      ["2025-02", "Alice", "1"],
    ], { totalRows: 12, rowsTruncated: true });
    const result = aggregateBrowserTable(source, {
      groupByColumn: 1,
      operation: "count",
    });

    expect(result).toMatchObject({
      complete: false,
      rowsScanned: 2,
      totalRows: 12,
      groups: [{ key: "Alice", value: 2, rowCount: 2 }],
    });
    expect(result.warnings).toContain("Only 2 of 12 visible rows were available.");
  });

  it("does not call a complete DOM page a complete paginated dataset", () => {
    const source = snapshot([
      ["2025-01", "Alice", "1"],
      ["2025-02", "Bob", "1"],
    ], { textPreview: "24 records found Page 1 of 12 1-2 of 24" });
    const result = aggregateBrowserTable(source, {
      groupByColumn: "Customer",
      operation: "count",
    });

    expect(result).toMatchObject({
      complete: false,
      pageScope: {
        complete: false,
        datasetRowsReported: 24,
        page: 1,
        pages: 12,
        visibleRange: { start: 1, end: 2 },
      },
    });
    expect(result.warnings).toContain(
      "The page reports more records/pages than the 2 table row(s) aggregated; paginate or use a complete report/export.",
    );
  });

  it("reads a page phrase before a comma, inside one and in capitals as one page of more", () => {
    for (const text of [
      "Page 1 of 5, sorted by date",
      "Showing 1-10 of 500, newest first",
      "Showing 1-10 OF 500",
      "1-10, of 500",
      "Page 1, of 5",
      "1,234, records found",
      "x1,234 records found",
    ]) {
      const result = aggregateBrowserTable(snapshot([["2025", "Alice", "1"]], { textPreview: text }), {
        groupByColumn: "Customer",
        valueColumn: "Orders",
        operation: "sum",
      });
      expect(result.complete, text).toBe(false);
      expect(result.warnings.some((warning) => warning.includes("paginate or use a complete report/export")), text).toBe(true);
    }
  });

  it("ignores explicit non-data rows without making a complete report incomplete", () => {
    const result = aggregateBrowserTable(snapshot([
      ["1970", "No records found for this period.", ""],
      ["2025", "Alice", "1"],
      ["2025", "Alice", "1"],
    ]), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      operation: "sum",
    });

    expect(result).toMatchObject({
      complete: true,
      ignoredRows: 1,
      skippedRows: 0,
      groups: [{ key: "Alice", value: 2, rowCount: 2 }],
    });
  });

  it("fails explicitly for unknown columns and non-numeric sum rows", () => {
    const source = snapshot([["2025-01", "Alice", "unknown"]]);

    expect(() => aggregateBrowserTable(source, {
      groupByColumn: "Missing",
      valueColumn: "Orders",
    })).toThrow(/available columns: 0="Period", 1="Customer", 2="Orders"/u);

    const result = aggregateBrowserTable(source, {
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });
    expect(result).toMatchObject({ complete: false, groups: [], skippedRows: 1 });
  });

  it("fails explicitly when a rowQuery where or select column is missing", () => {
    const source = snapshot([["2025-01", "Alice", "1"]]);

    expect(() => aggregateBrowserTable(source, {
      groupByColumn: "Customer",
      operation: "count",
      rowQuery: {
        where: [{ column: "Missing filter", equalsAny: ["Alice"] }],
        select: ["Orders"],
      },
    })).toThrow(/rowQuery\.where\[0\]\.column "Missing filter" was not found; available columns/u);

    expect(() => aggregateBrowserTable(source, {
      groupByColumn: "Customer",
      operation: "count",
      rowQuery: {
        where: [{ column: "Customer", equalsAny: ["Alice"] }],
        select: ["Missing projection"],
      },
    })).toThrow(/rowQuery\.select\[0\] "Missing projection" was not found; available columns/u);
  });

  it("merges deterministic aggregates from multiple complete table pages", () => {
    const first = aggregateBrowserTable(snapshot([
      ["2025-01", "Alice", "1"],
      ["2025-02", "Bob", "1"],
    ], { textPreview: "3 records found" }), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });
    const second = aggregateBrowserTable(snapshot([
      ["2025-03", "Alice", "1"],
    ], { textPreview: "3 records found" }), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });

    const result = mergeBrowserTableAggregateResults([first, second], {
      mode: "all_pages",
      pagesScanned: 2,
      rowsRepresented: 3,
      datasetRowsReported: 3,
    }, true);

    expect(result).toMatchObject({
      complete: true,
      tableComplete: true,
      pagesScanned: 2,
      rowsScanned: 3,
      pageScope: { complete: true, datasetRowsReported: 3 },
      groups: [
        { key: "Alice", value: 2, rowCount: 2 },
        { key: "Bob", value: 1, rowCount: 1 },
      ],
    });
  });

  it("merges row projections in page order under one global maxRows cap", () => {
    const query = {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      rowQuery: {
        where: [{ column: "Customer", equalsAny: ["Alex"] }],
        select: ["Account ID", "Email"],
        maxRows: 3,
      },
    } as const;
    const headers = ["Period", "Customer", "Account ID", "Email", "Orders"];
    const first = aggregateBrowserTable(snapshot([
      ["2025-01", "Alex", "acct-1", "one@example.test", "1"],
      ["2025-02", "Alex", "acct-2", "two@example.test", "2"],
    ], { headers, textPreview: "4 records found" }), query);
    const second = aggregateBrowserTable(snapshot([
      ["2025-03", "Alex", "acct-3", "three@example.test", "3"],
      ["2025-04", "Alex", "acct-4", "four@example.test", "4"],
    ], { headers, textPreview: "4 records found" }), query);

    const result = mergeBrowserTableAggregateResults([first, second], {
      mode: "all_pages",
      pagesScanned: 2,
      rowsRepresented: 4,
      datasetRowsReported: 4,
    }, true);

    expect(result).toMatchObject({
      complete: true,
      tableComplete: true,
      pagesScanned: 2,
      rowsScanned: 4,
      pageScope: { complete: true },
      groups: [{ key: "Alex", value: 10, rowCount: 4 }],
      rowQuery: {
        rows: [
          ["acct-1", "one@example.test"],
          ["acct-2", "two@example.test"],
          ["acct-3", "three@example.test"],
        ],
        matchedRows: 4,
        returnedRows: 3,
        truncated: true,
        complete: false,
      },
    });
  });

  it("classifies dashboard-path tables as windowed with an explicit scope warning", () => {
    const result = aggregateBrowserTable(snapshot([
      ["Alice", "2"],
      ["Bob", "1"],
    ], {
      headers: ["Customer", "Items"],
      url: "https://shop.example.test/admin/admin/dashboard/",
    }), {
      groupByColumn: "Customer",
      valueColumn: "Items",
    });

    expect(result.scopeContext).toEqual({
      url: "https://shop.example.test/admin/admin/dashboard/",
      title: "Customer report",
      windowed: "yes",
    });
    expect(result.warnings).toContain(
      "This table appears to cover a limited recent time window, not the entire history; " +
      "do not treat its aggregates as lifetime or all-time totals.",
    );
  });

  it("classifies a 'Last 7 days' captioned table as windowed with the matched period phrase", () => {
    const result = aggregateBrowserTable(snapshot([
      ["Alice", "2"],
    ], {
      headers: ["Customer", "Items"],
      label: "Customers — Last 7 Days",
    }), {
      groupByColumn: "Customer",
      valueColumn: "Items",
    });

    expect(result.scopeContext).toEqual({
      url: "https://example.test/report",
      title: "Customer report",
      tableLabel: "Customers — Last 7 Days",
      nearbyPeriodText: "Last 7 Days",
      windowed: "yes",
    });
    expect(result.warnings).toContain(
      'This table appears to cover a limited recent time window ("Last 7 Days"), not the entire history; ' +
      "do not treat its aggregates as lifetime or all-time totals.",
    );
  });

  it("finds a period phrase in page text near the labeled table but not page-wide", () => {
    const nearby = aggregateBrowserTable(snapshot([
      ["Alice", "2"],
    ], {
      headers: ["Customer", "Items"],
      label: "Bestsellers",
      textPreview: "Dashboard widgets Bestsellers showing data for this month only",
    }), {
      groupByColumn: "Customer",
      valueColumn: "Items",
    });
    expect(nearby.scopeContext).toMatchObject({ windowed: "yes", nearbyPeriodText: "this month" });

    const unlabeled = aggregateBrowserTable(snapshot([
      ["Alice", "2"],
    ], {
      headers: ["Customer", "Items"],
      textPreview: "Somewhere far away the page mentions last 30 days in an unrelated widget",
    }), {
      groupByColumn: "Customer",
      valueColumn: "Items",
    });
    expect(unlabeled.scopeContext.windowed).toBe("unknown");
  });

  it("classifies a table with an associated period-range selector control as windowed", () => {
    const result = aggregateBrowserTable(snapshot([
      ["Alice", "2"],
    ], {
      headers: ["Customer", "Items"],
      interactiveControls: {
        items: [
          { type: "text", name: "search" },
          { type: "select-one", name: "report_period", label: "Select Range" },
        ],
      },
    }), {
      groupByColumn: "Customer",
      valueColumn: "Items",
    });

    expect(result.scopeContext).toMatchObject({ windowed: "yes", nearbyPeriodText: "report period" });
  });

  it("keeps a plain report table at windowed unknown and never claims no", () => {
    const result = aggregateBrowserTable(snapshot([
      ["2025-01", "Alice", "1"],
      ["2025-02", "Bob", "3"],
    ]), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });

    expect(result.scopeContext).toEqual({
      url: "https://example.test/report",
      title: "Customer report",
      windowed: "unknown",
    });
    expect(result.warnings.join(" ")).not.toContain("limited recent time window");
  });

  it("propagates a windowed classification through merged pagination results", () => {
    const options = { groupByColumn: "Customer", valueColumn: "Items" } as const;
    const first = aggregateBrowserTable(snapshot([
      ["Alice", "1"],
    ], {
      headers: ["Customer", "Items"],
      label: "Customers — Last 7 Days",
      textPreview: "2 records found",
    }), options);
    const second = aggregateBrowserTable(snapshot([
      ["Bob", "1"],
    ], {
      headers: ["Customer", "Items"],
      label: "Customers — Last 7 Days",
      textPreview: "2 records found",
    }), options);

    const merged = mergeBrowserTableAggregateResults([first, second], {
      mode: "all_pages",
      pagesScanned: 2,
      rowsRepresented: 2,
      datasetRowsReported: 2,
    }, true);

    expect(merged.scopeContext).toMatchObject({
      tableLabel: "Customers — Last 7 Days",
      nearbyPeriodText: "Last 7 Days",
      windowed: "yes",
    });
    expect(merged.warnings).toContain(
      'This table appears to cover a limited recent time window ("Last 7 Days"), not the entire history; ' +
      "do not treat its aggregates as lifetime or all-time totals.",
    );
  });

  it("parses common US and European numeric formats without silent magnitude changes", () => {
    const result = aggregateBrowserTable(snapshot([
      ["2025-01", "Alice", "€1.234,56"],
      ["2025-02", "Alice", "1 234,56"],
      ["2025-03", "Bob", "$1,234.56"],
      ["2025-04", "Carol", "(£1.234,56)"],
    ]), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });

    expect(result).toMatchObject({
      complete: true,
      pageScope: { mode: "current_page" },
      groups: [
        { key: "Alice", value: 2469.12, rowCount: 2 },
        { key: "Bob", value: 1234.56, rowCount: 1 },
        { key: "Carol", value: -1234.56, rowCount: 1 },
      ],
    });

    const malformed = aggregateBrowserTable(snapshot([["2025-05", "Alice", "1,23,4"]]), {
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });
    expect(malformed).toMatchObject({ complete: false, skippedRows: 1, groups: [] });

    for (const ambiguous of ["1,234", "1.234"]) {
      const ambiguousResult = aggregateBrowserTable(snapshot([["2025-06", "Alice", ambiguous]]), {
        groupByColumn: "Customer",
        valueColumn: "Orders",
      });
      expect(ambiguousResult).toMatchObject({ complete: false, skippedRows: 1, groups: [] });
    }
  });
});

function snapshot(
  rows: string[][],
  options: {
    readonly headers?: string[];
    readonly totalRows?: number;
    readonly rowsTruncated?: boolean;
    readonly textPreview?: string;
    readonly url?: string;
    readonly label?: string;
    readonly interactiveControls?: BrowserTableAggregateSnapshot["interactiveControls"];
  } = {},
): BrowserTableAggregateSnapshot {
  const headers = options.headers ?? ["Period", "Customer", "Orders"];
  return {
    providerId: "test-browser",
    url: options.url ?? "https://example.test/report",
    title: "Customer report",
    ...(options.textPreview !== undefined ? { textPreview: options.textPreview } : {}),
    ...(options.interactiveControls !== undefined ? { interactiveControls: options.interactiveControls } : {}),
    visibleTables: {
      items: [{
        kind: "table",
        ...(options.label !== undefined ? { label: options.label } : {}),
        headers: [headers],
        rows,
        totalHeaderRows: 1,
        totalRows: options.totalRows ?? rows.length,
        totalColumns: headers.length,
        headersTruncated: false,
        rowsTruncated: options.rowsTruncated ?? false,
        columnsTruncated: false,
        cellTextTruncated: false,
      }],
      total: 1,
      truncated: false,
    },
  } as BrowserTableAggregateSnapshot;
}

// A page with NO table and a page where the caller asked for the WRONG table read almost identically
// in prose and mean opposite things. Only the first is unsatisfiable, and only the first may be
// allowed to stand down the completion guard's aggregate requirement — so only the first is typed.
describe("no-aggregatable-table classification", () => {
  it("types the zero-visible-tables failure so a consumer can stop asking", () => {
    expect(() => aggregateBrowserTable(
      { visibleTables: { items: [], total: 0, truncated: false } } as never,
      { tableIndex: 0, operation: "count" } as never,
    )).toThrow(OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE);
  });

  it("leaves a wrong tableIndex untyped, because asking again with a valid one works", () => {
    let message = "";
    try {
      aggregateBrowserTable(
        { visibleTables: { items: [{ headers: ["A"], rows: [["1"]] }], total: 1, truncated: false } } as never,
        { tableIndex: 4, operation: "count" } as never,
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("tableIndex 4 is unavailable");
    expect(message).not.toContain(OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE);
  });
});
