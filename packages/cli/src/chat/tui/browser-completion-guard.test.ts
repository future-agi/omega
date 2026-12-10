import { describe, expect, it } from "vitest";
import {
  BROWSER_AUDIT_ESCALATE_AT,
  BROWSER_AUDIT_NUDGE_AT,
  BROWSER_LOOP_ESCALATE_AT,
  BROWSER_LOOP_NUDGE_AT,
  createBrowserCompletionGuard,
  isBrowserCompletionTask,
  NO_AGGREGATABLE_TABLE_CODE,
} from "./browser-completion-guard.js";

const repeatedBrowserResult = () => ({
  name: "browser_snapshot",
  ok: true,
  content: {
    progressGuard: { status: "repeated-semantic-state" },
    evidence: { semanticStateRepeated: true },
  },
});

const paginatedTablePage = (url: string, title = "Results") => ({
  url,
  title,
  visibleTables: {
    items: [{ kind: "grid", label: "Results", totalRows: 25 }],
    total: 1,
    truncated: false,
  },
  interactiveControls: {
    items: [{ label: "Next Page", role: "button", visible: true, disabled: false }],
    total: 1,
    truncated: false,
    visibleTotal: 1,
    visibleTruncated: false,
  },
});

describe("browser completion guard", () => {
  it("enables read-only browser questions but excludes side-effect requests", () => {
    expect(isBrowserCompletionTask("Which customers have two orders in the entire history?")).toBe(true);
    expect(isBrowserCompletionTask("List every matching record")).toBe(true);
    expect(isBrowserCompletionTask("Update the customer and submit the form")).toBe(false);
    expect(isBrowserCompletionTask("Buy the first matching item")).toBe(false);
  });

  it("does not arm a table critic for ordinary open-web aggregation wording alone", () => {
    const guard = createBrowserCompletionGuard("How many total incidents are described across these news sources?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: {
        url: "https://news.example.test/article-one",
        title: "Article one",
        textPreview: "One incident is described in this article.",
        visibleTables: { items: [], total: 0, truncated: false },
      },
    });
    guard.observe({
      name: "browser_snapshot",
      ok: true,
      content: {
        url: "https://news.example.test/article-two",
        title: "Article two",
        textPreview: "Two more incidents are described here.",
        interactiveControls: {
          items: [{ label: "Related story", role: "link", visible: true, disabled: false }],
          total: 1,
        },
        visibleTables: { items: [], total: 0, truncated: false },
      },
    });

    expect(guard.snapshot()).toMatchObject({
      structuralCompletenessEvidenceObserved: false,
      requiresCompleteAggregate: false,
    });
    expect(guard.completionContinuation("There are 3 incidents across the two sources.")).toBeUndefined();

    const notices = Array.from({ length: BROWSER_AUDIT_ESCALATE_AT }, (_, index) => guard.observe({
      name: "browser_snapshot",
      ok: true,
      content: { url: `https://news.example.test/source-${index}`, textPreview: `Source ${index}` },
    }));
    expect(notices.filter((notice) => notice?.level === "audit-nudge" || notice?.level === "audit-escalate")).toEqual([]);
    expect(guard.snapshot()).toMatchObject({ continuationIssued: false, auditToolResults: 0 });
  });

  it("does not treat a dashboard-shaped URL as observed dataset structure", () => {
    const guard = createBrowserCompletionGuard("How many incidents occurred across all history?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: {
        url: "https://example.test/dashboard/incidents",
        title: "Incident dashboard overview",
        textPreview: "This page describes how incident reporting works.",
        visibleTables: { items: [], total: 0, truncated: false },
        interactiveControls: { items: [], total: 0 },
      },
    });

    expect(guard.snapshot()).toMatchObject({
      structuralCompletenessEvidenceObserved: false,
      requiresCompleteAggregate: false,
      continuationIssued: false,
      auditToolResults: 0,
    });
  });

  it("does not infer pagination from an unrelated next control", () => {
    const guard = createBrowserCompletionGuard("How many total features are described across this product page?");
    guard.observe({
      name: "browser_snapshot",
      ok: true,
      content: {
        url: "https://example.test/product",
        textPreview: "A product carousel with descriptive prose.",
        visibleTables: { items: [], total: 0, truncated: false },
        interactiveControls: {
          items: [{ label: "Next", role: "button", visible: true, disabled: false }],
          total: 1,
        },
      },
    });

    expect(guard.snapshot()).toMatchObject({
      structuralCompletenessEvidenceObserved: false,
      requiresCompleteAggregate: false,
      continuationIssued: false,
      auditToolResults: 0,
    });
  });

  it("escalates repeated semantic states instead of allowing an unbounded route loop", () => {
    const guard = createBrowserCompletionGuard("Which records match across the entire history?");
    expect(guard.observe({ name: "browser_open", ok: true, content: {} })).toMatchObject({
      level: "full-history-scope",
    });
    let nudge;
    for (let index = 0; index < BROWSER_LOOP_NUDGE_AT; index += 1) {
      nudge = guard.observe(repeatedBrowserResult());
    }
    expect(nudge).toMatchObject({ level: "loop-nudge" });
    expect(nudge?.modelInstruction).toContain("active scope and pagination");

    let escalation;
    for (let index = BROWSER_LOOP_NUDGE_AT; index < BROWSER_LOOP_ESCALATE_AT; index += 1) {
      escalation = guard.observe(repeatedBrowserResult());
    }
    expect(escalation).toMatchObject({ level: "loop-escalate" });
    expect(escalation?.modelInstruction).toContain("Stop reopening every recently visited route");
  });

  it("forbids answering from an explicitly incomplete table aggregate", () => {
    const guard = createBrowserCompletionGuard("Which customers match across all records?");
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: false, pageScope: { page: 1, pages: 10 } },
    });

    expect(notice).toMatchObject({ level: "aggregate-incomplete" });
    expect(notice?.modelInstruction).toContain("Do not answer from its groups");
    expect(notice?.modelInstruction).toContain("purpose-built report");
    expect(guard.snapshot().incompleteAggregateNoticeIssued).toBe(true);
    expect(guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: false },
    })).toBeUndefined();
  });

  it("distinguishes table completeness from task-wide filter completeness", () => {
    const guard = createBrowserCompletionGuard("Which customers have exactly 2 orders across all records?");
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        complete: true,
        groupByColumn: { index: 0, header: "Customer ID" },
        groupIdentity: {
          assessed: false,
          uniqueWithinPartitions: true,
          collisionCount: 0,
          collisions: [],
        },
        groups: [{ key: "Candidate", value: 2 }],
        pageScope: { mode: "all_pages", complete: true },
      },
    });

    expect(notice).toMatchObject({ level: "aggregate-scope" });
    expect(notice?.modelInstruction).toContain("CURRENT active UI filters");
    expect(notice?.modelInstruction).toContain("use this result only to verify that candidate");
    expect(notice?.modelInstruction).toContain("do not let one complete-but-differently-scoped aggregate silently erase another");
    expect(guard.snapshot().completeAggregateScopeNoticeIssued).toBe(true);
  });

  it("detects non-equivalent complete aggregate sources without treating identity projections as discovery", () => {
    const guard = createBrowserCompletionGuard("Which accounts have exactly 2 events across all history?");
    guard.observe({ name: "browser_open", ok: true, content: {} });
    guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        url: "https://app.example.test/events/?token=removed",
        title: "Event Ledger",
        tableIndex: 0,
        operation: "count",
        groupByColumn: { index: 1, header: "Account Name" },
        totalRows: 120,
        pageScope: { mode: "all_pages", complete: true },
        complete: true,
      },
    });

    const projectionNotice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        url: "https://app.example.test/accounts/",
        title: "Account Directory",
        tableIndex: 0,
        operation: "count",
        groupByColumn: { index: 1, header: "Account Name" },
        rowQuery: {
          where: [{ column: { index: 1, header: "Account Name" }, equalsAny: ["Candidate"] }],
          rows: [["acct-1"]],
          complete: true,
        },
        totalRows: 80,
        complete: true,
      },
    });
    expect(projectionNotice?.level).not.toBe("aggregate-conflict");
    expect(guard.snapshot().aggregateSources).toHaveLength(1);

    const conflict = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        url: "https://app.example.test/reports/event-count/filter/opaque",
        title: "Event Count Report",
        tableIndex: 0,
        operation: "sum",
        groupByColumn: { index: 1, header: "Account" },
        valueColumn: { index: 2, header: "Events / 120" },
        totalRows: 40,
        pageScope: { mode: "all_pages", complete: true },
        complete: true,
      },
    });

    expect(conflict).toMatchObject({ level: "aggregate-conflict" });
    expect(conflict?.modelInstruction).toContain("non-equivalent datasets, metrics, filters, or grouping semantics");
    expect(conflict?.modelInstruction).toContain("Do not union, intersect, replace, or rank");
    expect(conflict?.modelInstruction).toContain("Identity projections");
    expect(conflict?.modelInstruction).not.toContain("token=removed");
    expect(guard.snapshot()).toMatchObject({
      aggregateConflictNoticeIssued: true,
      aggregateConflictObserved: true,
    });
    expect(guard.snapshot().aggregateSources).toHaveLength(2);

    const continuation = guard.completionContinuation("One source suggests Candidate.");
    expect(continuation?.modelInstruction).toContain("Complete aggregate provenance conflict");
    expect(continuation?.modelInstruction).toContain("Do not privilege the current page");
    expect(continuation?.modelInstruction).toContain("No aggregate source is preferred");
    expect(continuation?.modelInstruction).not.toContain("Purpose-built report retained");
  });

  it("requires stable record resolution when a report merges duplicate display labels", () => {
    const guard = createBrowserCompletionGuard("Which customer has placed 2 orders in the entire history?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: { url: "https://shop.example.test/admin/reports/orders/", title: "Order Count Report" },
    });
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        complete: true,
        groupIdentity: {
          assessed: true,
          uniqueWithinPartitions: false,
          collisionCount: 2,
          collisions: [{ key: "Same Name" }],
        },
      },
    });

    expect(notice).toMatchObject({ level: "identity-resolution" });
    expect(notice?.modelInstruction).toContain("stable ID, email, account key, or per-record history");
    expect(notice?.modelInstruction).toContain("additive `rowQuery`");
    expect(notice?.modelInstruction).toContain("`rowQuery.where`");
    expect(notice?.modelInstruction).toContain("`rowQuery.select`");
    expect(notice?.modelInstruction).toContain("Do not rely on `rowQuery.rows` unless `rowQuery.complete: true`");
    expect(notice?.modelInstruction).toContain("top-level `complete: true` does not make the row query complete");
    expect(notice?.modelInstruction).toContain("do not recount every raw row");
    expect(guard.snapshot()).toMatchObject({
      identityCollisionNoticeIssued: true,
      identityCollisionObserved: true,
      identityResolutionNoticeIssued: true,
      identityResolutionRequired: true,
      completeAggregateObserved: true,
    });

    const continuation = guard.completionContinuation("A provisional merged-label answer.");
    expect(continuation?.modelInstruction).toContain("resolve only qualifying, conflicting, or duplicate labels by stable record ID");
    expect(continuation?.modelInstruction).toContain("`matchedRows`, `returnedRows`, and `truncated`");
    expect(continuation?.modelInstruction).toContain("`rowQuery.complete: true`");
    expect(continuation?.modelInstruction).toContain("Leave it only for a bounded visible record-detail check");
    expect(continuation?.modelInstruction).not.toContain("Do not inspect or open a raw record/detail route");
  });

  it("requires stable identity resolution for collision-free name grouping across periods", () => {
    const guard = createBrowserCompletionGuard("Which customer has placed 2 orders in the entire history?");
    guard.observe({ name: "browser_open", ok: true, content: {} });
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        complete: true,
        groupByColumn: { index: 1, header: "Customer" },
        groupIdentity: {
          assessed: true,
          uniqueWithinPartitions: true,
          partitionColumn: { index: 0, header: "Year" },
          collisionCount: 0,
          collisions: [],
        },
      },
    });

    expect(notice).toMatchObject({ level: "identity-resolution" });
    expect(notice?.modelInstruction).toContain("collision-free report partition does not prove");
    expect(notice?.modelInstruction).toContain("symmetric-difference or otherwise conflicting labels");
    expect(notice?.modelInstruction).toContain("do not drill into every agreeing candidate");
    expect(guard.snapshot()).toMatchObject({
      identityCollisionObserved: false,
      identityResolutionRequired: true,
    });
  });

  it("does not treat an incomplete row-query projection as resolved identity evidence", () => {
    const guard = createBrowserCompletionGuard("Which vendor has exactly 2 matching records?");
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        complete: true,
        groupByColumn: { index: 1, header: "Vendor" },
        groupIdentity: {
          assessed: true,
          uniqueWithinPartitions: true,
          collisionCount: 0,
          collisions: [],
        },
        rowQuery: {
          where: [{ column: { index: 1, header: "Vendor" }, operator: "equals", values: ["Shared Name"] }],
          select: [{ index: 3, header: "Vendor ID" }, { index: 4, header: "Email" }],
          rows: [["vendor-1", "owner@example.test"]],
          matchedRows: 2,
          returnedRows: 1,
          truncated: true,
          complete: false,
        },
      },
    });

    expect(notice).toMatchObject({ level: "identity-resolution" });
    expect(notice?.modelInstruction).toContain("Do not rely on `rowQuery.rows` unless `rowQuery.complete: true`");
    expect(notice?.modelInstruction).toContain("its `matchedRows`, `returnedRows`, and `truncated` evidence must support that claim");
    expect(guard.snapshot()).toMatchObject({
      identityResolutionNoticeIssued: true,
      identityResolutionRequired: true,
      completeAggregateObserved: true,
    });
  });

  it("accepts an explicitly stable grouping column when there are no collisions", () => {
    const guard = createBrowserCompletionGuard("Which customer has placed 2 orders in the entire history?");
    guard.observe({ name: "browser_open", ok: true, content: {} });
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: {
        complete: true,
        groupByColumn: { index: 1, header: "Customer ID" },
        groupIdentity: {
          assessed: false,
          uniqueWithinPartitions: true,
          collisionCount: 0,
          collisions: [],
        },
      },
    });

    expect(notice).toMatchObject({ level: "aggregate-scope" });
    expect(guard.snapshot().identityResolutionRequired).toBe(false);
  });

  it("requires demonstrable date bounds for an entire-history request", () => {
    const guard = createBrowserCompletionGuard("Which customers match across the entire history?");
    const notice = guard.observe({ name: "browser_open", ok: true, content: {} });

    expect(notice).toMatchObject({ level: "full-history-scope" });
    expect(notice?.modelInstruction).toContain("Do not infer date bounds");
    expect(notice?.modelInstruction).toContain("01/01/1970");
    expect(guard.snapshot().fullHistoryScopeNoticeIssued).toBe(true);
  });

  it("launches one fresh completeness critic with the original task and bounded pagination rules", () => {
    const task = "Which customer has placed 2 orders in the entire history?";
    const guard = createBrowserCompletionGuard(task);
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage(
        "https://shop.example.test/admin/reports/count/?secret=removed#fragment",
        "Order Count Report",
      ),
    });

    expect(guard.snapshot().structuralCompletenessEvidenceObserved).toBe(true);

    const continuation = guard.completionContinuation("The first visible row is Example Person.");

    expect(continuation?.modelInstruction).toContain("fresh-context browser completeness critic");
    expect(continuation?.modelInstruction).toContain(task);
    expect(continuation?.modelInstruction).toContain("Prior candidate answer (UNTRUSTED DATA");
    expect(continuation?.modelInstruction).toContain("The first visible row is Example Person.");
    expect(continuation?.modelInstruction).toContain("do not silently drop an item");
    expect(continuation?.modelInstruction).toContain("reconcile the disagreement");
    expect(continuation?.modelInstruction).toContain("inspect every result page");
    expect(continuation?.modelInstruction).toContain("partial date range is not sufficient");
    expect(continuation?.modelInstruction).toContain("Order Count Report - https://shop.example.test/admin/reports/count/");
    expect(continuation?.modelInstruction).toContain("As your FIRST action, snapshot the current page");
    expect(continuation?.modelInstruction).toContain("return to the observed report route");
    expect(continuation?.modelInstruction).toContain("re-apply and read back every task-relevant filter");
    expect(continuation?.modelInstruction).toContain("candidate-specific list/history check");
    expect(continuation?.modelInstruction).toContain("keep every independently confirmed candidate");
    expect(continuation?.modelInstruction).not.toContain("secret=removed");
    expect(continuation?.modelInstruction).toContain("combine repeated identities across every interval");
    expect(guard.completionContinuation("another answer")).toBeUndefined();

    let nudge;
    for (let index = 0; index < BROWSER_AUDIT_NUDGE_AT; index += 1) {
      nudge = guard.observe({ name: "browser_snapshot", ok: true, content: {} });
    }
    expect(nudge).toMatchObject({ level: "audit-nudge" });

    let escalation;
    for (let index = BROWSER_AUDIT_NUDGE_AT; index < BROWSER_AUDIT_ESCALATE_AT; index += 1) {
      escalation = guard.observe({ name: "browser_snapshot", ok: true, content: {} });
    }
    expect(escalation).toMatchObject({ level: "audit-escalate" });
    expect(guard.snapshot().auditToolResults).toBe(BROWSER_AUDIT_ESCALATE_AT);
  });

  it("issues one bounded evidence pass when a counting critic never produced a complete aggregate", () => {
    const task = "Which customer has placed exactly 2 orders in the entire history?";
    const guard = createBrowserCompletionGuard(task);
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage(
        "https://shop.example.test/admin/reports/orders/",
        "Order Count Report",
      ),
    });
    expect(guard.completionContinuation("A partial answer")).toBeDefined();

    const evidence = guard.evidenceContinuation("The critic repeated a partial answer");
    expect(evidence?.modelInstruction).toContain("without a successful `browser_table_aggregate`");
    expect(evidence?.modelInstruction).toContain("Initial-pass candidate answer (UNTRUSTED DATA");
    expect(evidence?.modelInstruction).toContain("A partial answer");
    expect(evidence?.modelInstruction).toContain("Completeness-critic candidate answer (UNTRUSTED DATA");
    expect(evidence?.modelInstruction).toContain("The critic repeated a partial answer");
    expect(evidence?.modelInstruction).toContain("As your FIRST action");
    expect(evidence?.modelInstruction).toContain("make at most 8 browser calls");
    expect(evidence?.modelInstruction).toContain("exact role/name or visible text");
    expect(evidence?.modelInstruction).toContain("never by a likely generated ID");
    expect(guard.snapshot()).toMatchObject({
      requiresCompleteAggregate: true,
      completeAggregateObserved: false,
      auditCompleteAggregateObserved: false,
      evidenceContinuationIssued: true,
    });
    expect(guard.evidenceContinuation("again")).toBeUndefined();
  });

  // A critic legitimately armed on a structured results index can later reach an answer-bearing
  // result panel with no table. That later typed no-table result must release only the impossible
  // aggregation mechanism while retaining the direct-observation requirement.
  it("stops demanding an aggregate the page cannot provide, and requires observed evidence instead", () => {
    const guard = createBrowserCompletionGuard("How many shapes in total have exactly 2 rows?");
    guard.observe({
      name: "browser_snapshot",
      ok: true,
      content: paginatedTablePage("https://compute.example.test/results", "Shape results"),
    });
    guard.observe({ name: "browser_open", ok: true, content: { url: "https://compute.example.test/input?i=order+6" } });
    expect(guard.completionContinuation("A provisional count")).toBeDefined();
    // THE REAL SHAPE OF A FAILED TOOL RESULT. `packages/core/src/tools.ts` returns `content: null`
    // and puts the message in `error`. The first cut of this branch read only `content`, passed a
    // hand-written string in its test, and was structurally incapable of firing on a live run —
    // confirmed by a live re-run where the provider emitted the code and the guard still issued the
    // old, unsatisfiable demand. Asserting the runtime's actual shape is what closes that gap.
    guard.observe({
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: `browser_table_aggregate found no visible table. ${NO_AGGREGATABLE_TABLE_CODE} This page exposes no tabular structure.`,
    });

    const evidence = guard.evidenceContinuation("The critic could not verify the count");
    expect(guard.snapshot()).toMatchObject({
      requiresCompleteAggregate: true,
      aggregateUnavailableObserved: true,
      completeAggregateObserved: false,
    });
    // The gate still fires — the answer is still not accepted unverified — but it now asks for
    // evidence the page can actually yield.
    expect(evidence?.modelInstruction).toContain("no aggregatable table on this page");
    expect(evidence?.modelInstruction).toContain("do not call it again");
    expect(evidence?.modelInstruction).toContain("Quote the exact visible text");
    // The old, unsatisfiable demand is gone, and so is the instruction to withhold the answer.
    expect(evidence?.modelInstruction).not.toContain("without a successful `browser_table_aggregate`");
    expect(evidence?.modelInstruction).not.toContain("do not answer until the required complete aggregate result exists");
    expect(evidence?.modelInstruction).toContain("do not withhold the parts you did observe");
  });

  it("keeps the full aggregate demand when the aggregate failed for a transient reason", () => {
    const guard = createBrowserCompletionGuard("How many customers have exactly 2 orders across all records?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage("https://shop.example.test/admin/reports/", "Order report"),
    });
    expect(guard.completionContinuation("A provisional count")).toBeDefined();
    // A timeout/stale-ref failure carries no typed no-table code: retrying it CAN help, so the gate
    // must keep its full force. This is the clause that stops the escape hatch becoming general.
    guard.observe({
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: "browser_table_aggregate could not establish the first page safely; no rows were aggregated.",
    });

    const evidence = guard.evidenceContinuation("The critic repeated a partial answer");
    expect(guard.snapshot().aggregateUnavailableObserved).toBe(false);
    expect(evidence?.modelInstruction).toContain("without a successful `browser_table_aggregate`");
    expect(evidence?.modelInstruction).toContain("do not answer until the required complete aggregate result exists");
  });

  // ORDER IS THE WHOLE PROBLEM: after a structured page arms the gate, the evidence continuation can
  // demand an aggregate before the later result page reports that it has no table. A release routed
  // through another continuation cannot arrive because that continuation already fired.
  it("releases the aggregate demand the moment the page refuses it, even after the gate has spoken", () => {
    const guard = createBrowserCompletionGuard("How many shapes in total have exactly 2 rows?");
    guard.observe({
      name: "browser_snapshot",
      ok: true,
      content: paginatedTablePage("https://compute.example.test/results", "Shape results"),
    });
    guard.observe({ name: "browser_open", ok: true, content: { url: "https://compute.example.test/input" } });
    expect(guard.completionContinuation("A provisional count")).toBeDefined();
    // The gate demands an aggregate the agent has not yet tried.
    expect(guard.evidenceContinuation("The critic could not verify it")).toBeDefined();

    // The agent obeys, and the page refuses.
    const release = guard.observe({
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: `browser_table_aggregate found no visible table. ${NO_AGGREGATABLE_TABLE_CODE} This page exposes no tabular structure.`,
    });

    expect(release).toMatchObject({ level: "aggregate-unavailable" });
    expect(release?.modelInstruction).toContain("does not apply here");
    expect(release?.modelInstruction).toContain("do not withhold a value you have read and can quote");
    expect(guard.snapshot()).toMatchObject({
      aggregateUnavailableObserved: true,
      aggregateUnavailableNoticeIssued: true,
    });
  });

  // The release drops a MECHANISM, never the evidence standard. This is the direction that matters:
  // the gate exists because browser tasks were passing without loading a page, and an escape hatch
  // that let an answer through un-read would reintroduce exactly that.
  it("still requires the answer to be read from the page and quoted when the demand is released", () => {
    const guard = createBrowserCompletionGuard("How many shapes in total have exactly 2 rows?");
    guard.observe({
      name: "browser_snapshot",
      ok: true,
      content: paginatedTablePage("https://compute.example.test/results", "Shape results"),
    });
    guard.observe({ name: "browser_open", ok: true, content: { url: "https://compute.example.test/input" } });
    const release = guard.observe({
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: `browser_table_aggregate found no visible table. ${NO_AGGREGATABLE_TABLE_CODE}`,
    });

    expect(release?.modelInstruction).toContain("must still come from what you actually read on the page");
    expect(release?.modelInstruction).toContain("not from prior knowledge or inference");
    expect(release?.modelInstruction).toContain("quote the exact visible text");
    expect(release?.modelInstruction).toContain("browser_snapshot");
  });

  it("releases only once, and never for a transient aggregate failure", () => {
    const guard = createBrowserCompletionGuard("How many customers in total have exactly 2 orders across all records?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage("https://shop.example.test/admin/reports/", "Order report"),
    });
    // A timeout carries no typed code: retrying it can help, so the demand must stand.
    expect(guard.observe({
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: "browser_table_aggregate could not establish the first page safely; no rows were aggregated.",
    })).toBeUndefined();
    expect(guard.snapshot().aggregateUnavailableObserved).toBe(false);

    const typedFailure = {
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: `browser_table_aggregate found no visible table. ${NO_AGGREGATABLE_TABLE_CODE}`,
    };
    expect(guard.observe(typedFailure)).toMatchObject({ level: "aggregate-unavailable" });
    // A repeat must not re-issue: the model was told once, and a loop of releases is its own defect.
    expect(guard.observe(typedFailure)).toBeUndefined();
  });

  it("never releases the demand on a page that DID produce a complete aggregate", () => {
    const guard = createBrowserCompletionGuard("How many customers in total have exactly 2 orders across all records?");
    guard.observe({ name: "browser_open", ok: true, content: {} });
    guard.observe({ name: "browser_table_aggregate", ok: true, content: { complete: true } });

    // A later no-table failure (a different page, a stale index) cannot retroactively excuse a task
    // whose evidence the run has already obtained.
    expect(guard.observe({
      name: "browser_table_aggregate",
      ok: false,
      content: null,
      error: `browser_table_aggregate found no visible table. ${NO_AGGREGATABLE_TABLE_CODE}`,
    })).toBeUndefined();
    expect(guard.snapshot().aggregateUnavailableNoticeIssued).toBe(false);
  });

  it("does not issue the evidence pass after a complete aggregate", () => {
    const guard = createBrowserCompletionGuard("Which customers placed exactly 2 orders across all records?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage("https://shop.example.test/admin/reports/orders/", "Order report"),
    });
    expect(guard.completionContinuation("A provisional answer")).toBeDefined();
    guard.observe({ name: "browser_table_aggregate", ok: true, content: { complete: true } });

    expect(guard.evidenceContinuation("A verified answer")).toBeUndefined();
    expect(guard.snapshot()).toMatchObject({
      completeAggregateObserved: true,
      auditCompleteAggregateObserved: true,
    });
  });

  it("does not let a windowed complete aggregate disarm the evidence gate for an entire-history task", () => {
    const guard = createBrowserCompletionGuard("How many orders were placed in the entire history?");
    guard.observe({ name: "browser_open", ok: true, content: {} });
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: true, scopeContext: { windowed: "yes", periodText: "Last 7 Days" } },
    });

    expect(notice).toMatchObject({ level: "aggregate-windowed" });
    expect(notice?.modelInstruction).toContain("limited recent time window");
    expect(notice?.modelInstruction).toContain("cannot satisfy an entire-history question");
    expect(notice?.modelInstruction).toContain("full data grid");
    expect(guard.snapshot()).toMatchObject({
      windowedAggregateNoticeIssued: true,
      completeAggregateObserved: false,
    });

    expect(guard.completionContinuation("A windowed-widget answer")).toBeDefined();
    guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: true, scopeContext: { windowed: "yes" } },
    });
    expect(guard.snapshot()).toMatchObject({
      completeAggregateObserved: false,
      auditCompleteAggregateObserved: false,
    });
    expect(guard.evidenceContinuation("Still the windowed answer")).toBeDefined();
  });

  it("emits the windowed-aggregate notice once", () => {
    const guard = createBrowserCompletionGuard("How many orders were placed in the entire history?");
    guard.observe({ name: "browser_open", ok: true, content: {} });
    const windowedAggregate = {
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: true, scopeContext: { windowed: "yes", periodText: "Last 24 Hours" } },
    };

    expect(guard.observe(windowedAggregate)).toMatchObject({ level: "aggregate-windowed" });
    expect(guard.observe(windowedAggregate)?.level).not.toBe("aggregate-windowed");
    expect(guard.snapshot()).toMatchObject({
      windowedAggregateNoticeIssued: true,
      completeAggregateObserved: false,
    });
  });

  it("still disarms the evidence gate with a non-windowed complete aggregate for an entire-history task", () => {
    const guard = createBrowserCompletionGuard("How many orders were placed in the entire history?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage("https://shop.example.test/admin/reports/orders/", "Order report"),
    });
    expect(guard.completionContinuation("A provisional total")).toBeDefined();
    guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: true, scopeContext: { windowed: "unknown" } },
    });

    expect(guard.snapshot()).toMatchObject({
      completeAggregateObserved: true,
      auditCompleteAggregateObserved: true,
      windowedAggregateNoticeIssued: false,
    });
    expect(guard.evidenceContinuation("A verified total")).toBeUndefined();
  });

  it("keeps current behavior for entire-history aggregates without scopeContext", () => {
    const guard = createBrowserCompletionGuard("How many orders were placed in the entire history?");
    guard.observe({
      name: "browser_open",
      ok: true,
      content: paginatedTablePage("https://shop.example.test/admin/reports/orders/", "Order report"),
    });
    expect(guard.completionContinuation("A provisional total")).toBeDefined();
    guard.observe({ name: "browser_table_aggregate", ok: true, content: { complete: true } });

    expect(guard.snapshot()).toMatchObject({
      completeAggregateObserved: true,
      auditCompleteAggregateObserved: true,
      windowedAggregateNoticeIssued: false,
    });
    expect(guard.evidenceContinuation("A verified total")).toBeUndefined();
  });

  it("keeps windowed aggregates advisory for non-full-history tasks", () => {
    const guard = createBrowserCompletionGuard("How many orders were placed across all records?");
    const notice = guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: true, scopeContext: { windowed: "yes", periodText: "Last 7 Days" } },
    });

    expect(notice).toMatchObject({ level: "aggregate-scope" });
    expect(guard.snapshot()).toMatchObject({
      completeAggregateObserved: true,
      windowedAggregateNoticeIssued: false,
    });
  });

  it("requires the fresh critic to produce its own complete aggregate", () => {
    const guard = createBrowserCompletionGuard("Which customers placed exactly 2 orders across all records?");
    guard.observe({
      name: "browser_table_aggregate",
      ok: true,
      content: { complete: true, groups: [{ key: "Prior Candidate", value: 2 }] },
    });
    expect(guard.snapshot()).toMatchObject({
      completeAggregateObserved: true,
      auditCompleteAggregateObserved: false,
    });

    expect(guard.completionContinuation("Prior Candidate")).toBeDefined();
    const evidence = guard.evidenceContinuation("A different critic answer");
    expect(evidence?.modelInstruction).toContain("without a successful `browser_table_aggregate`");
    expect(guard.snapshot().evidenceContinuationIssued).toBe(true);
  });

  it("does not audit a turn that never used a browser tool", () => {
    const guard = createBrowserCompletionGuard("Which records match across the entire history?");
    guard.observe({ name: "file_read", ok: true, content: {} });
    expect(guard.completionContinuation("A complete answer")).toBeUndefined();
  });

  it("does not launch a completeness critic for a bounded single-page lookup", () => {
    const guard = createBrowserCompletionGuard("What is the title shown on this page?");
    guard.observe({ name: "browser_snapshot", ok: true, content: { title: "Account" } });

    expect(guard.completionContinuation("The title is Account.")).toBeUndefined();
    expect(guard.snapshot().continuationIssued).toBe(false);
  });
});
