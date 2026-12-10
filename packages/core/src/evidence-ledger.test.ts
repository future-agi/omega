import { describe, it, expect } from "vitest";
import {
  createEvidenceLedger,
  evidenceOriginKey,
  sourceDiversityGate,
  sourceDiversityGateReceipt,
  sourceDiversityRevisionInstruction,
  sourceDiversityUnresolvedReceipt,
  structuredRowEvidenceGate,
  structuredRowEvidenceGateReceipt,
  structuredRowEvidenceRevisionInstruction,
  structuredRowEvidenceUnresolvedReceipt,
  structuredRowDeadlineAuditInstruction,
  structuredRowRetrievalProgress,
  structuredRowMappingAuditReceipt,
  structuredRowMappingRevisionInstruction,
  structuredRowMappingUnresolvedReceipt,
  OMEGA_EVIDENCE_LEDGER_PROTOCOL,
} from "./evidence-ledger.js";

describe("evidenceOriginKey", () => {
  it("collapses subdomains to the registrable key and strips www", () => {
    expect(evidenceOriginKey("https://en.wikipedia.org/wiki/Foo")).toBe("wikipedia.org");
    expect(evidenceOriginKey("https://www.example.com/a?b=c")).toBe("example.com");
    expect(evidenceOriginKey("https://example.com")).toBe("example.com");
  });

  it("keeps three labels under common multi-label public suffixes", () => {
    expect(evidenceOriginKey("https://bbc.co.uk/news")).toBe("bbc.co.uk");
    expect(evidenceOriginKey("https://www.cnn.co.uk/x")).toBe("cnn.co.uk");
    expect(evidenceOriginKey("https://edition.cnn.com/x")).toBe("cnn.com");
  });

  it("refuses hosts that are not open-web evidence (IPs, localhost, .local)", () => {
    expect(evidenceOriginKey("http://127.0.0.1:7770/app")).toBeUndefined();
    expect(evidenceOriginKey("http://192.168.1.10:8080/")).toBeUndefined();
    expect(evidenceOriginKey("http://203.0.113.30:9999/")).toBeUndefined();
    expect(evidenceOriginKey("http://localhost:3000/")).toBeUndefined();
    expect(evidenceOriginKey("http://shop.local/")).toBeUndefined();
    expect(evidenceOriginKey("not a url")).toBeUndefined();
  });
});

describe("evidence ledger accounting", () => {
  it("attributes web_fetch origins only on SUCCESS", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "c1", name: "web_fetch", args: { url: "https://en.wikipedia.org/wiki/X" } });
    ledger.noteToolResult({ id: "c1", name: "web_fetch", ok: false });
    ledger.noteToolCall({ id: "c2", name: "web_fetch", args: { url: "https://en.wikipedia.org/wiki/Y" } });
    ledger.noteToolResult({ id: "c2", name: "web_fetch", ok: true });
    const snap = ledger.snapshot();
    expect(snap.protocol).toBe(OMEGA_EVIDENCE_LEDGER_PROTOCOL);
    expect(snap.origins).toEqual(["wikipedia.org"]);
    expect(snap.receipts).toBe(1);
    expect(snap.internetResearchCalls).toBe(2);
  });

  it("lets URL-less browser reads inherit the last SUCCESSFUL navigation origin", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "o1", name: "browser_open", args: { url: "https://www.theguardian.com/a" } });
    ledger.noteToolResult({ id: "o1", name: "browser_open", ok: true });
    ledger.noteToolCall({ id: "s1", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({ id: "s1", name: "browser_snapshot", ok: true });
    // A FAILED navigation must not move the origin the next read inherits.
    ledger.noteToolCall({ id: "o2", name: "browser_open", args: { url: "https://walled.example.com/" } });
    ledger.noteToolResult({ id: "o2", name: "browser_open", ok: false });
    ledger.noteToolCall({ id: "s2", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({ id: "s2", name: "browser_snapshot", ok: true });
    const snap = ledger.snapshot();
    expect(snap.origins).toEqual(["theguardian.com"]);
    expect(snap.receipts).toBe(3);
  });

  it.each([
    { label: "reports its URL", content: { url: "https://a.example/page", text: "page text" } },
    { label: "omits its URL", content: { text: "page text" } },
  ])("attributes a no-ID web result that $label after an invalid no-ID call", ({ content }) => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ name: "web_fetch", args: { url: "https://a.example/page" } });
    ledger.noteToolCall({ name: "web_fetch", args: { url: "not-a-url" } });
    ledger.noteToolResult({ name: "web_fetch", ok: true, content });
    expect(ledger.snapshot()).toMatchObject({ origins: ["a.example"], distinctOrigins: 1 });
  });

  it("does not observe a no-ID orchestration result without call correlation", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ name: "run_orchestration_script", args: { script: "return 1;" } });
    ledger.noteToolResult({
      name: "run_orchestration_script",
      ok: true,
      content: {
        ok: true,
        protocol: "omega-orchestration-script-run/v0",
        communicationBoundary: "untrusted-inter-agent-artifact",
        runId: "osr-aaaaaaaaaaaaaaaa",
        attempt: 1,
        status: "done",
        counts: { requested: 0, replayed: 0, launched: 0, succeeded: 0, failed: 0, running: 0, queued: 0 },
        logs: [],
        result: 1,
      },
    });
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("records a successful interpreter run as observation, not certification", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "sh1", name: "shell", args: { command: "ls -la" } });
    ledger.noteToolResult({ id: "sh1", name: "shell", ok: true });
    expect(ledger.snapshot()).toMatchObject({ computeObserved: false, recomputeEvidence: false });
    ledger.noteToolCall({ id: "sh2", name: "terminal_exec", args: { cmd: "python3 -c \"print(sum([1,2]))\"" } });
    ledger.noteToolResult({ id: "sh2", name: "terminal_exec", ok: true });
    expect(ledger.snapshot()).toMatchObject({
      computeObserved: true,
      certifiedRecomputeEvidence: false,
      recomputeEvidence: false,
    });
  });

  it("idempotently reconciles a completed call when its stream-time event was absent or replayed", () => {
    const ledger = createEvidenceLedger();
    const fetchCall = { id: "f1", name: "web_fetch", args: { url: "https://api.example.org/data" } };
    ledger.noteToolCall(fetchCall);
    ledger.noteToolCall(fetchCall);
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true });
    const computeCall = { id: "sh", name: "shell", args: { command: "python3 aggregate.py saved/data.json" } };
    ledger.noteToolCall(computeCall);
    ledger.noteToolResult({ id: "sh", name: "shell", ok: true });
    expect(ledger.snapshot()).toMatchObject({
      internetResearchCalls: 1,
      researchCalls: 1,
      computeObserved: true,
      certifiedRecomputeEvidence: false,
      recomputeEvidence: false,
    });
    expect(sourceDiversityGate(ledger, "FINAL ANSWER: Alpha").singleSource).toBe(true);
  });

  it("never counts failed local compute as recompute evidence", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "sh1", name: "shell", args: { command: "curl https://x.example | jq ." } });
    ledger.noteToolResult({ id: "sh1", name: "shell", ok: false });
    expect(ledger.snapshot()).toMatchObject({ computeObserved: false, recomputeEvidence: false });
  });

  it("records artifact-backed computation without waiving source diversity", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://api.example.org/data" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true });
    expect(sourceDiversityGate(ledger, "FINAL ANSWER: Alpha").singleSource).toBe(true);
    ledger.noteArtifactBackedComputeObserved();
    expect(ledger.snapshot()).toMatchObject({
      computeObserved: true,
      certifiedRecomputeEvidence: false,
      recomputeEvidence: false,
    });
    expect(sourceDiversityGate(ledger, "FINAL ANSWER: Alpha").singleSource).toBe(true);

    // The deprecated compatibility alias also records observation only.
    const legacy = createEvidenceLedger();
    legacy.noteArtifactBackedCompute();
    expect(legacy.snapshot()).toMatchObject({ computeObserved: true, recomputeEvidence: false });
  });

  it("does not let certificate-shaped interpreter output manufacture a diversity waiver", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({
      id: "f1",
      name: "web_fetch",
      args: { url: "https://api.example.org/data" },
    });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true });
    ledger.noteToolCall({
      id: "sh1",
      name: "terminal_exec",
      args: {
        cmd: "node emit.js --protocol omega-certified-recompute/v1 --complete true --independent true",
      },
    });
    ledger.noteToolResult({ id: "sh1", name: "terminal_exec", ok: true });

    expect(ledger.snapshot()).toMatchObject({
      computeObserved: true,
      certifiedRecomputeEvidence: false,
      recomputeEvidence: false,
    });
    expect(sourceDiversityGate(ledger, "draft material").singleSource).toBe(true);
  });
});

describe("hasSourceQuote", () => {
  const PAGE_TEXT =
    "The municipal audit reported that the bridge rehabilitation cost 4.2 million dollars in 2021.";

  it("matches a verbatim quote from a successfully opened web_fetch source", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://audit.example.org/report" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true, content: PAGE_TEXT });
    expect(ledger.hasSourceQuote("the bridge rehabilitation cost 4.2 million dollars in 2021")).toBe(true);
  });

  it("normalizes case and punctuation on both sides before matching", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://audit.example.org/report" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true, content: PAGE_TEXT });
    expect(ledger.hasSourceQuote("“The bridge rehabilitation cost 4.2 million dollars in 2021.”")).toBe(true);
  });

  it("rejects a quote that never appeared in any collected source", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://audit.example.org/report" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true, content: PAGE_TEXT });
    expect(ledger.hasSourceQuote("the bridge rehabilitation cost 9.7 million euros in 2019")).toBe(false);
  });

  it("rejects short quotes even when their words appear in a source", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://audit.example.org/report" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true, content: PAGE_TEXT });
    expect(ledger.hasSourceQuote("4.2 million")).toBe(false);
    expect(ledger.hasSourceQuote("")).toBe(false);
  });

  it("never counts a quote read from a tainted browser page (model-typed echo)", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "form", name: "browser_open", args: { url: "https://source.example/form" } });
    ledger.noteToolResult({
      id: "form",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/form", textPreview: "An unrelated form" },
    });
    ledger.noteToolCall({
      id: "type",
      name: "browser_type",
      args: { ref: "field", text: "the bridge rehabilitation cost 4.2 million dollars" },
    });
    ledger.noteToolResult({ id: "type", name: "browser_type", ok: true });
    ledger.noteToolCall({ id: "snap", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({
      id: "snap",
      name: "browser_snapshot",
      ok: true,
      content: { url: "https://source.example/form", textPreview: "the bridge rehabilitation cost 4.2 million dollars" },
    });
    expect(ledger.hasSourceQuote("the bridge rehabilitation cost 4.2 million dollars")).toBe(false);
  });

  it("never grounds a quote in web_search snippets (discovery is not sourcing)", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "s1", name: "web_search", args: { query: "bridge cost" } });
    ledger.noteToolResult({ id: "s1", name: "web_search", ok: true, content: PAGE_TEXT });
    expect(ledger.hasSourceQuote("the bridge rehabilitation cost 4.2 million dollars in 2021")).toBe(false);
  });
});

describe("sourceDiversityGate", () => {
  it("fires on the wrong-fact-floor shape: one origin, no recompute, non-empty answer", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "s", name: "web_search", args: { query: "q" } });
    ledger.noteToolResult({ id: "s", name: "web_search", ok: true });
    ledger.noteToolCall({ id: "o1", name: "browser_open", args: { url: "https://en.wikipedia.org/wiki/X" } });
    ledger.noteToolResult({ id: "o1", name: "browser_open", ok: true });
    ledger.noteToolCall({ id: "o2", name: "browser_open", args: { url: "https://wikipedia.org/wiki/Y" } });
    ledger.noteToolResult({ id: "o2", name: "browser_open", ok: true });
    const gate = sourceDiversityGate(ledger, "FINAL ANSWER: 1847");
    expect(gate.singleSource).toBe(true);
    expect(gate.origins).toEqual(["wikipedia.org"]);
    expect(sourceDiversityRevisionInstruction(gate)).not.toContain("wikipedia.org");
    expect(sourceDiversityRevisionInstruction(gate)).toContain("at most one targeted attempt");
    expect(sourceDiversityGateReceipt(gate)).toContain("one successfully opened source origin");
    expect(sourceDiversityUnresolvedReceipt(gate)).toContain("no second independent source");
  });

  it("never treats URLs inside discovery or browser-input arguments as opened sources", () => {
    const ledger = createEvidenceLedger();
    for (const [index, name] of ["web_search", "browser_type"].entries()) {
      for (const domain of ["one-source.example", "two-source.example"]) {
        const id = `${name}-${index}-${domain}`;
        const value = `https://${domain}/article`;
        ledger.noteToolCall({
          id,
          name,
          args: name === "web_search" ? { query: value } : { ref: "field", text: value },
        });
        ledger.noteToolResult({ id, name, ok: true, content: { results: [] } });
      }
    }

    expect(ledger.snapshot()).toMatchObject({ receipts: 0, origins: [], distinctOrigins: 0 });
    expect(sourceDiversityGate(ledger, "FINAL ANSWER: value")).toMatchObject({ singleSource: true });
  });

  it("attributes redirects to the successful final origin instead of requested shorteners", () => {
    const ledger = createEvidenceLedger();
    for (const [index, name] of ["browser_open", "web_fetch"].entries()) {
      const id = `redirect-${index}`;
      ledger.noteToolCall({ id, name, args: { url: `https://short-${index}.example/start` } });
      ledger.noteToolResult({
        id,
        name,
        ok: true,
        content: {
          url: `https://same-source.example/article-${index}`,
          text: `Redirected page ${index}`,
        },
      });
    }

    expect(ledger.snapshot()).toMatchObject({
      receipts: 2,
      origins: ["same-source.example"],
      distinctOrigins: 1,
    });
    expect(sourceDiversityGate(ledger, "FINAL ANSWER: value")).toMatchObject({ singleSource: true });

    for (const [index, name] of ["browser_open", "web_fetch"].entries()) {
      const id = `private-redirect-${index}`;
      ledger.noteToolCall({ id, name, args: { url: `https://public-shortener-${index}.example/start` } });
      ledger.noteToolResult({
        id,
        name,
        ok: true,
        content: { url: `http://127.0.0.1:${8_000 + index}/private`, text: "Private destination" },
      });
    }
    expect(ledger.snapshot()).toMatchObject({
      receipts: 2,
      origins: ["same-source.example"],
      distinctOrigins: 1,
    });
  });

  it("stays silent once a SECOND distinct origin was read", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://en.wikipedia.org/wiki/X" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true });
    ledger.noteToolCall({ id: "f2", name: "web_fetch", args: { url: "https://www.britannica.com/y" } });
    ledger.noteToolResult({ id: "f2", name: "web_fetch", ok: true });
    expect(sourceDiversityGate(ledger, "FINAL ANSWER: 1927").singleSource).toBe(false);
  });

  it("still fires when only an uncertified local recomputation ran", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://api.example.org/data" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true });
    ledger.noteToolCall({ id: "sh", name: "shell", args: { command: "python3 aggregate.py saved/*.json" } });
    ledger.noteToolResult({ id: "sh", name: "shell", ok: true });
    const gate = sourceDiversityGate(ledger, "FINAL ANSWER: 42");
    expect(gate).toMatchObject({
      singleSource: true,
      computeObserved: true,
      certifiedRecomputeEvidence: false,
      recomputeEvidence: false,
    });
  });

  it("fires on a snippets-only answer (internet research ran, no page ever opened)", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "s", name: "web_search", args: { query: "q" } });
    ledger.noteToolResult({ id: "s", name: "web_search", ok: true });
    const gate = sourceDiversityGate(ledger, "FINAL ANSWER: from memory");
    expect(gate.singleSource).toBe(true);
    expect(gate.origins).toEqual([]);
    expect(sourceDiversityRevisionInstruction(gate)).toContain("no source page was successfully opened");
  });

  it("never fires on a turn with no web research at all (pure coding/local work)", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "sh", name: "shell", args: { command: "pnpm test" } });
    ledger.noteToolResult({ id: "sh", name: "shell", ok: true });
    ledger.noteToolCall({ id: "e", name: "edit_file", args: { path: "x.ts" } });
    ledger.noteToolResult({ id: "e", name: "edit_file", ok: true });
    expect(sourceDiversityGate(ledger, "done, tests pass").singleSource).toBe(false);
  });

  it("never fires on a local-app browser turn (IP/localhost origins are not web evidence)", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "o", name: "browser_open", args: { url: "http://203.0.113.30:7770/catalog" } });
    ledger.noteToolResult({ id: "o", name: "browser_open", ok: true });
    ledger.noteToolCall({ id: "s", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({ id: "s", name: "browser_snapshot", ok: true });
    expect(sourceDiversityGate(ledger, "the cart total is $12").singleSource).toBe(false);
  });

  it("never fires on an empty answer", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "f1", name: "web_fetch", args: { url: "https://example.com/" } });
    ledger.noteToolResult({ id: "f1", name: "web_fetch", ok: true });
    expect(sourceDiversityGate(ledger, "   ").singleSource).toBe(false);
  });

  it("fails closed to silence when the origin bound overflows (cannot prove single-source)", () => {
    const ledger = createEvidenceLedger();
    for (let i = 0; i < 2100; i += 1) {
      const id = `f${i}`;
      ledger.noteToolCall({ id, name: "web_fetch", args: { url: `https://example${i}.com/` } });
      ledger.noteToolResult({ id, name: "web_fetch", ok: true });
    }
    const gate = sourceDiversityGate(ledger, "FINAL ANSWER: x");
    expect(ledger.truncated).toBe(true);
    expect(gate.singleSource).toBe(false);
  });
});

describe("structuredRowEvidenceGate", () => {
  const completedSpreadsheet = {
    path: "catalog.xlsx",
    selectedSheet: { index: 1, name: "Catalog" },
    truncated: false,
    rows: [
      { row: 1, text: "values\tTitle", startOffset: 0, totalChars: 12 },
      { row: 2, text: "values\tAlpha Atlas", startOffset: 0, totalChars: 18 },
      { row: 3, text: "values\tBeta Borough", startOffset: 0, totalChars: 19 },
      { row: 4, text: "values\tGamma Gardens", startOffset: 0, totalChars: 20 },
    ],
  } as const;

  function noteSpreadsheetCall(
    ledger: ReturnType<typeof createEvidenceLedger>,
    id: string,
    path: string,
    args: Record<string, unknown> = {},
  ): void {
    ledger.noteToolCall({ id, name: "extract_spreadsheet", args: { path, ...args } });
  }

  function recordSuccessfulSource(
    ledger: ReturnType<typeof createEvidenceLedger>,
    id: string,
    identifyingText: string,
  ): void {
    ledger.noteToolCall({ id: `${id}-search`, name: "web_search", args: { query: identifyingText } });
    ledger.noteToolResult({ id: `${id}-search`, name: "web_search", ok: true, content: { results: [] } });
    ledger.noteToolCall({
      id: `${id}-open`,
      name: "browser_open",
      args: { url: `https://${id}.example/record` },
    });
    ledger.noteToolResult({
      id: `${id}-open`,
      name: "browser_open",
      ok: true,
      content: { text: `${identifyingText} independently supported` },
    });
  }

  it("requests one audit for uncovered data rows and clears after row-specific research", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    recordSuccessfulSource(ledger, "s1", "Alpha Atlas");
    recordSuccessfulSource(ledger, "s2", "Beta Borough");

    const gate = structuredRowEvidenceGate(ledger, "[alpha, beta, guessed-gamma]");
    expect(gate).toEqual({
      requiresAudit: true,
      requiresMappingAudit: false,
      answerCardinality: 3,
      rowCount: 3,
      coveredRows: 2,
      uncoveredRows: ["sheet 1, row 4"],
    });
    expect(structuredRowEvidenceGateReceipt(gate)).toContain("2 of 3");
    expect(structuredRowEvidenceRevisionInstruction(gate)).toContain("sheet 1, row 4");
    expect(structuredRowEvidenceRevisionInstruction(gate)).not.toContain("Gamma Gardens");
    expect(structuredRowEvidenceUnresolvedReceipt(gate)).toContain("must not be guessed");

    recordSuccessfulSource(ledger, "s3", "Gamma Gardens");
    expect(structuredRowEvidenceGate(ledger, "[alpha, beta, gamma]")).toMatchObject({
      requiresAudit: false,
      requiresMappingAudit: false,
      rowCount: 3,
      coveredRows: 3,
      uncoveredRows: [],
    });
  });

  it("stays silent for incomplete extraction, no web enrichment, one data row, or an empty answer", () => {
    const partial = createEvidenceLedger();
    noteSpreadsheetCall(partial, "partial", "catalog.xlsx");
    partial.noteToolResult({
      id: "partial",
      name: "extract_spreadsheet",
      ok: true,
      content: { ...completedSpreadsheet, truncated: true },
    });
    recordSuccessfulSource(partial, "partial", "Alpha Atlas");
    expect(structuredRowEvidenceGate(partial, "draft").requiresAudit).toBe(false);

    const localOnly = createEvidenceLedger();
    noteSpreadsheetCall(localOnly, "local", "catalog.xlsx");
    localOnly.noteToolResult({
      id: "local",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    expect(structuredRowEvidenceGate(localOnly, "three local rows").requiresAudit).toBe(false);

    const oneRow = createEvidenceLedger();
    noteSpreadsheetCall(oneRow, "one", "catalog.xlsx");
    oneRow.noteToolResult({
      id: "one",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        ...completedSpreadsheet,
        rows: completedSpreadsheet.rows.slice(0, 2),
      },
    });
    recordSuccessfulSource(oneRow, "one", "unrelated query");
    expect(structuredRowEvidenceGate(oneRow, "one answer").requiresAudit).toBe(false);
    expect(structuredRowEvidenceGate(localOnly, "  ").requiresAudit).toBe(false);
  });

  it("reassembles bounded row fragments before evaluating coverage", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "fragment-1", "fragmented.xlsx");
    ledger.noteToolResult({
      id: "fragment-1",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        path: "fragmented.xlsx",
        selectedSheet: { index: 1, name: "Rows" },
        truncated: true,
        nextSheetIndex: 1,
        nextRow: 1,
        nextRowOffset: 9,
        rows: [{ row: 1, text: "values\tTi", startOffset: 0, totalChars: 12 }],
      },
    });
    noteSpreadsheetCall(ledger, "fragment-2", "fragmented.xlsx", {
      sheetIndex: 1,
      row: 1,
      rowOffset: 9,
    });
    ledger.noteToolResult({
      id: "fragment-2",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        path: "fragmented.xlsx",
        selectedSheet: { index: 1, name: "Rows" },
        truncated: false,
        rows: [
          { row: 1, text: "tle", startOffset: 9, totalChars: 12 },
          { row: 2, text: "values\tAlpha", startOffset: 0, totalChars: 12 },
          { row: 3, text: "values\tBeta", startOffset: 0, totalChars: 11 },
        ],
      },
    });
    recordSuccessfulSource(ledger, "fragment", "Alpha");
    expect(structuredRowEvidenceGate(ledger, "two answers")).toMatchObject({
      requiresAudit: true,
      rowCount: 2,
      coveredRows: 1,
      uncoveredRows: ["sheet 1, row 3"],
    });
  });

  it("does not mistake successful search snippets for opened-source row evidence", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    for (const [index, title] of ["Alpha Atlas", "Beta Borough", "Gamma Gardens"].entries()) {
      const id = `search-${index}`;
      ledger.noteToolCall({ id, name: "web_search", args: { query: title } });
      ledger.noteToolResult({ id, name: "web_search", ok: true, content: { snippet: title } });
    }
    expect(structuredRowEvidenceGate(ledger, "three guessed answers")).toMatchObject({
      // All-zero coverage is ambiguous (for example a spreadsheet summary plus unrelated web
      // research), so the mechanical gate stays silent rather than causing an unnecessary pass.
      requiresAudit: false,
      requiresMappingAudit: false,
      rowCount: 3,
      coveredRows: 0,
    });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      // Exact answer cardinality makes this an observable row projection rather than unrelated
      // prose, so zero opened-source coverage is now actionable without inspecting any value.
      requiresAudit: true,
      requiresMappingAudit: false,
      rowCount: 3,
      coveredRows: 0,
    });
    const malformedGate = structuredRowEvidenceGate(
      ledger,
      "FINAL ANSWER: first, second, third, fourth, fifth",
    );
    expect(malformedGate).toMatchObject({
      requiresMappingAudit: true,
      answerCardinality: 5,
      rowCount: 3,
    });
    expect(structuredRowMappingAuditReceipt(malformedGate)).toContain(
      "5 output slots for 3 populated rows",
    );
    expect(structuredRowMappingRevisionInstruction(malformedGate)).toContain("private row ledger");
    expect(structuredRowMappingRevisionInstruction(malformedGate)).not.toContain("Gamma Gardens");
    expect(structuredRowMappingUnresolvedReceipt(malformedGate)).toContain(
      "revised answer still has 5 output slots for 3 populated rows",
    );
  });

  it("counts quoted comma-containing output values as single slots", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "places.xlsx");
    const rows = [
      "values\tName",
      "values\tAlpha Atlas",
      "values\tBeta Borough",
    ].map((text, index) => ({ row: index + 1, text, startOffset: 0, totalChars: text.length }));
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        path: "places.xlsx",
        selectedSheet: { index: 1, name: "Places" },
        truncated: false,
        rows,
      },
    });
    recordSuccessfulSource(ledger, "alpha", "Alpha Atlas");
    recordSuccessfulSource(ledger, "beta", "Beta Borough");

    expect(structuredRowEvidenceGate(
      ledger,
      'FINAL ANSWER: "Washington, D.C.", Paris',
    )).toMatchObject({
      answerCardinality: 2,
      rowCount: 2,
      requiresMappingAudit: false,
    });
  });

  it("does not call a later-row extraction complete when earlier rows were never read", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "late", "partial.xlsx", { row: 10 });
    ledger.noteToolResult({
      id: "late",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        path: "partial.xlsx",
        selectedSheet: { index: 1, name: "Rows" },
        truncated: false,
        rows: [
          { row: 10, text: "values\tAlpha Atlas", startOffset: 0, totalChars: 18 },
          { row: 11, text: "values\tBeta Borough", startOffset: 0, totalChars: 19 },
        ],
      },
    });
    recordSuccessfulSource(ledger, "late-source", "Alpha Atlas");

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 0,
      structuredRowsCoveredBySources: 0,
    });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second")).toMatchObject({
      requiresAudit: false,
      requiresMappingAudit: false,
      rowCount: 0,
    });
  });

  it("uses the first identifying cell instead of a later long description", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "descriptions.xlsx");
    const texts = [
      "values\tName\tDescription",
      "values\tAlpha Atlas\tA very long narrative description that is not the record identifier",
      "values\tBeta Borough\tAnother long narrative description that is not the record identifier",
    ];
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        path: "descriptions.xlsx",
        selectedSheet: { index: 1, name: "Descriptions" },
        truncated: false,
        rows: texts.map((text, index) => ({ row: index + 1, text, startOffset: 0, totalChars: text.length })),
      },
    });
    recordSuccessfulSource(ledger, "alpha", "Alpha Atlas");
    recordSuccessfulSource(ledger, "beta", "Beta Borough");

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 2,
      structuredRowsCoveredBySources: 2,
      structuredRowsUncovered: [],
    });
  });

  it("credits successful browser content reached through an opaque result reference", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({ id: "search", name: "web_search", args: { query: "Alpha Atlas" } });
    ledger.noteToolResult({ id: "search", name: "web_search", ok: true, content: { results: [] } });
    ledger.noteToolCall({ id: "open", name: "browser_open", args: { ref_id: "result-1" } });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { text: "The Alpha Atlas record supports this mapping." },
    });

    expect(ledger.snapshot()).toMatchObject({
      distinctOrigins: 0,
      structuredSpreadsheetRows: 3,
      structuredRowsCoveredBySources: 1,
    });
    expect(structuredRowEvidenceGate(ledger, "three row outputs")).toMatchObject({
      requiresAudit: true,
      coveredRows: 1,
      uncoveredRows: ["sheet 1, row 3", "sheet 1, row 4"],
    });
  });

  it("does not credit row identifiers echoed by browser typing or form actions", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({ id: "open", name: "browser_open", args: { url: "https://unrelated.example/page" } });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { text: "An unrelated form" },
    });
    ledger.noteToolCall({ id: "type", name: "browser_type", args: { ref: "field", text: "Alpha Atlas Beta Borough Gamma Gardens" } });
    ledger.noteToolResult({
      id: "type",
      name: "browser_type",
      ok: true,
      content: { textPreview: "Alpha Atlas Beta Borough Gamma Gardens" },
    });
    ledger.noteToolCall({ id: "snapshot", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({
      id: "snapshot",
      name: "browser_snapshot",
      ok: true,
      content: { textPreview: "Search Alpha Atlas Beta Borough Gamma Gardens results" },
    });
    ledger.noteToolCall({
      id: "search-open",
      name: "browser_open",
      args: { url: "https://search.example/results?q=Alpha+Atlas+Beta+Borough+Gamma+Gardens" },
    });
    ledger.noteToolResult({
      id: "search-open",
      name: "browser_open",
      ok: true,
      content: {
        url: "https://search.example/results?q=Alpha+Atlas+Beta+Borough+Gamma+Gardens",
        textPreview: "Alpha Atlas Beta Borough Gamma Gardens search results",
      },
    });

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 3,
      structuredRowsCoveredBySources: 0,
    });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      rowCount: 3,
      coveredRows: 0,
    });
  });

  it("does not assemble source evidence from values injected by separate browser actions", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({ id: "open", name: "browser_open", args: { url: "https://source.example/form" } });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/form", textPreview: "An unrelated form" },
    });
    for (const [index, value] of ["Alpha", "Atlas", "Beta", "Borough"].entries()) {
      const id = `type-${index}`;
      ledger.noteToolCall({ id, name: "browser_type", args: { ref: `field-${index}`, text: value } });
      ledger.noteToolResult({ id, name: "browser_type", ok: true, content: { textPreview: value } });
    }
    ledger.noteToolCall({ id: "snapshot", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({
      id: "snapshot",
      name: "browser_snapshot",
      ok: true,
      content: {
        url: "https://source.example/form",
        textPreview: "Alpha Atlas Beta Borough",
      },
    });

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 3,
      structuredRowsCoveredBySources: 0,
    });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      coveredRows: 0,
    });
  });

  it("keeps page-level taint for input actions whose arguments do not reveal the entered text", () => {
    const cases = [
      { name: "browser_press_key", args: { key: "A" } },
      { name: "browser_select", args: { ref: "field", label: "Alpha Atlas" } },
    ] as const;
    for (const [index, input] of cases.entries()) {
      const ledger = createEvidenceLedger();
      noteSpreadsheetCall(ledger, `sheet-${index}`, "catalog.xlsx");
      ledger.noteToolResult({
        id: `sheet-${index}`,
        name: "extract_spreadsheet",
        ok: true,
        content: completedSpreadsheet,
      });
      ledger.noteToolCall({
        id: `open-${index}`,
        name: "browser_open",
        args: { url: "https://source.example/form" },
      });
      ledger.noteToolResult({
        id: `open-${index}`,
        name: "browser_open",
        ok: true,
        content: { url: "https://source.example/form", textPreview: "An unrelated form" },
      });
      ledger.noteToolCall({ id: `input-${index}`, name: input.name, args: input.args });
      ledger.noteToolResult({ id: `input-${index}`, name: input.name, ok: true });
      ledger.noteToolCall({ id: `snapshot-${index}`, name: "browser_snapshot", args: {} });
      ledger.noteToolResult({
        id: `snapshot-${index}`,
        name: "browser_snapshot",
        ok: true,
        content: {
          url: "https://source.example/form",
          textPreview: "Alpha Atlas Beta Borough Gamma Gardens",
        },
      });

      expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });
    }
  });

  it("preserves input taint across a same-site action-driven URL change", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({ id: "open", name: "browser_open", args: { url: "https://source.example/form" } });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/form", textPreview: "An unrelated form" },
    });
    ledger.noteToolCall({
      id: "type",
      name: "browser_type",
      args: { ref: "field", text: "Alpha Atlas Beta Borough Gamma Gardens" },
    });
    ledger.noteToolResult({ id: "type", name: "browser_type", ok: true });
    ledger.noteToolCall({ id: "submit", name: "browser_click", args: { ref: "submit" } });
    ledger.noteToolResult({
      id: "submit",
      name: "browser_click",
      ok: true,
      content: { url: "https://source.example/lookup" },
    });
    ledger.noteToolCall({ id: "snapshot", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({
      id: "snapshot",
      name: "browser_snapshot",
      ok: true,
      content: {
        url: "https://source.example/lookup",
        textPreview: "Alpha Atlas Beta Borough Gamma Gardens",
      },
    });

    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      coveredRows: 0,
    });
  });

  it("taints every browser URL query value, including unenumerated search keys", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    const url = "https://search.example/?s=Alpha+Atlas+Beta+Borough+Gamma+Gardens";
    ledger.noteToolCall({ id: "open", name: "browser_open", args: { url } });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url, textPreview: "Alpha Atlas Beta Borough Gamma Gardens search results" },
    });

    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });

    const pathUrl = "https://search.example/search/Alpha/Atlas/Beta/Borough/Gamma/Gardens";
    ledger.noteToolCall({ id: "path-open", name: "browser_open", args: { url: pathUrl } });
    ledger.noteToolResult({
      id: "path-open",
      name: "browser_open",
      ok: true,
      content: { url: pathUrl, textPreview: "Alpha Atlas Beta Borough Gamma Gardens search results" },
    });
    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });

    const hashUrl = "https://search.example/#/search/Alpha/Atlas/Beta/Borough/Gamma/Gardens";
    ledger.noteToolCall({ id: "hash-open", name: "browser_open", args: { url: hashUrl } });
    ledger.noteToolResult({
      id: "hash-open",
      name: "browser_open",
      ok: true,
      content: { url: hashUrl, textPreview: "Alpha Atlas Beta Borough Gamma Gardens search results" },
    });
    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });
  });

  it("does not credit row identifiers from browser URLs or zero-match query metadata", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({
      id: "open",
      name: "browser_open",
      args: { url: "https://search.example/Alpha-Atlas/Beta-Borough/Gamma-Gardens" },
    });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: {
        url: "https://search.example/Alpha-Atlas/Beta-Borough/Gamma-Gardens",
        title: "No matches",
        textPreview: "No matching records",
      },
    });
    ledger.noteToolCall({
      id: "query",
      name: "browser_dom_query",
      args: {
        selector: ".record",
        fields: [{ name: "title", source: "text" }],
        where: [{ field: "title", equalsAny: ["Alpha Atlas", "Beta Borough", "Gamma Gardens"] }],
      },
    });
    ledger.noteToolResult({
      id: "query",
      name: "browser_dom_query",
      ok: true,
      content: {
        url: "https://search.example/Alpha-Atlas/Beta-Borough/Gamma-Gardens",
        where: [{ field: "title", equalsAny: ["Alpha Atlas", "Beta Borough", "Gamma Gardens"] }],
        rows: [],
        matchedRows: 0,
        returnedRows: 0,
        complete: true,
      },
    });

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 3,
      structuredRowsCoveredBySources: 0,
    });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      coveredRows: 0,
    });
  });

  it("does not assemble row evidence across separate DOM records", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({
      id: "open",
      name: "browser_open",
      args: { url: "https://source.example/catalog" },
    });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/catalog", title: "Catalog" },
    });
    ledger.noteToolCall({
      id: "query",
      name: "browser_dom_query",
      args: { selector: ".record", fields: [{ name: "name", source: "text" }] },
    });
    ledger.noteToolResult({
      id: "query",
      name: "browser_dom_query",
      ok: true,
      content: {
        protocol: "omega-browser-dom-query/v0",
        fields: [{ name: "name", source: "text" }],
        rows: [
          { name: ["Alpha"] },
          { name: ["Atlas"] },
          { name: ["Beta"] },
          { name: ["Borough"] },
        ],
        matchedRows: 4,
        returnedRows: 4,
        complete: true,
      },
    });

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 3,
      structuredRowsCoveredBySources: 0,
    });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      rowCount: 3,
      coveredRows: 0,
    });
  });

  it("can corroborate an identifier from fields within one DOM record", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({
      id: "open",
      name: "browser_open",
      args: { url: "https://source.example/catalog" },
    });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/catalog", title: "Catalog" },
    });
    ledger.noteToolCall({ id: "query", name: "browser_dom_query", args: { selector: ".record" } });
    ledger.noteToolResult({
      id: "query",
      name: "browser_dom_query",
      ok: true,
      content: {
        protocol: "omega-browser-dom-query/v0",
        fields: [
          { name: "first", source: "text" },
          { name: "last", source: "text" },
        ],
        rows: [{ first: ["Alpha"], last: ["Atlas"] }],
        matchedRows: 1,
        returnedRows: 1,
        complete: true,
      },
    });

    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 1 });
  });

  it("does not treat DOM URL or attribute projections as rendered source text", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({
      id: "open",
      name: "browser_open",
      args: { url: "https://source.example/catalog" },
    });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/catalog", title: "Catalog" },
    });
    ledger.noteToolCall({
      id: "query",
      name: "browser_dom_query",
      args: { selector: ".record" },
    });
    const attributeSources = ["href", "id", "role", "aria-label", "title", "name", "type"];
    ledger.noteToolResult({
      id: "query",
      name: "browser_dom_query",
      ok: true,
      content: {
        protocol: "omega-browser-dom-query/v0",
        fields: attributeSources.map((source) => ({ name: source, source })),
        rows: [{
          href: ["https://source.example/Alpha-Atlas"],
          id: ["Alpha Atlas"],
          role: ["Alpha Atlas"],
          "aria-label": ["Alpha Atlas"],
          title: ["Alpha Atlas"],
          name: ["Alpha Atlas"],
          type: ["Alpha Atlas"],
        }],
        matchedRows: 1,
        returnedRows: 1,
        complete: true,
      },
    });
    ledger.noteToolCall({ id: "duplicate", name: "browser_dom_query", args: { selector: ".record" } });
    ledger.noteToolResult({
      id: "duplicate",
      name: "browser_dom_query",
      ok: true,
      content: {
        protocol: "omega-browser-dom-query/v0",
        fields: [
          { name: "target", source: "href" },
          { name: "target", source: "text" },
        ],
        rows: [{ target: ["Alpha Atlas"] }],
      },
    });
    ledger.noteToolCall({ id: "legacy", name: "browser_dom_query", args: { selector: ".record" } });
    ledger.noteToolResult({
      id: "legacy",
      name: "browser_dom_query",
      ok: true,
      content: {
        fields: [{ name: "target", source: "text" }],
        rows: [{ target: ["Alpha Atlas"] }],
      },
    });
    ledger.noteToolCall({ id: "raw", name: "browser_dom_query", args: { selector: ".record" } });
    ledger.noteToolResult({
      id: "raw",
      name: "browser_dom_query",
      ok: true,
      content: "Alpha Atlas",
    });

    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      coveredRows: 0,
    });
  });

  it("does not credit spreadsheet identifiers from fetch URL metadata", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({
      id: "fetch",
      name: "web_fetch",
      args: { url: "https://source.example/Alpha-Atlas/Beta-Borough/Gamma-Gardens" },
    });
    ledger.noteToolResult({
      id: "fetch",
      name: "web_fetch",
      ok: true,
      content: {
        url: "https://source.example/Alpha-Atlas/Beta-Borough/Gamma-Gardens",
        title: "No matches",
        text: "No matching records",
      },
    });

    expect(ledger.snapshot()).toMatchObject({
      structuredRowsCoveredBySources: 0,
      structuredRowsUncovered: ["sheet 1, row 2", "sheet 1, row 3", "sheet 1, row 4"],
    });
  });

  it("does not let fetched request-query echoes certify spreadsheet rows", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    const query = "Alpha+Atlas+Beta+Borough+Gamma+Gardens";
    ledger.noteToolCall({
      id: "web-fetch",
      name: "web_fetch",
      args: { url: `https://search.example/?q=${query}` },
    });
    ledger.noteToolResult({
      id: "web-fetch",
      name: "web_fetch",
      ok: true,
      content: { title: "Search results", text: "Alpha Atlas Beta Borough Gamma Gardens" },
    });
    ledger.noteToolCall({
      id: "fetch-url",
      name: "fetch_url",
      args: { url: `https://lookup.example/?s=${query}` },
    });
    ledger.noteToolResult({
      id: "fetch-url",
      name: "fetch_url",
      ok: true,
      content: { body: "Alpha Atlas Beta Borough Gamma Gardens" },
    });
    ledger.noteToolCall({
      id: "redirect-fetch",
      name: "web_fetch",
      args: { url: "https://search.example/go" },
    });
    ledger.noteToolResult({
      id: "redirect-fetch",
      name: "web_fetch",
      ok: true,
      content: {
        url: "https://search.example/search/Alpha/Atlas/Beta/Borough/Gamma/Gardens",
        title: "Search results",
        text: "Alpha Atlas Beta Borough Gamma Gardens",
      },
    });

    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });
    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second, third")).toMatchObject({
      requiresAudit: true,
      coveredRows: 0,
    });
  });

  it("clears typed-query taint only after a proven transition to a different source page", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({ id: "open", name: "browser_open", args: { url: "https://search.example/" } });
    ledger.noteToolResult({
      id: "open",
      name: "browser_open",
      ok: true,
      content: { url: "https://search.example/", text: "Search" },
    });
    ledger.noteToolCall({ id: "type", name: "browser_type", args: { ref: "field", text: "Alpha Atlas" } });
    ledger.noteToolResult({ id: "type", name: "browser_type", ok: true });
    ledger.noteToolCall({ id: "click", name: "browser_click", args: { ref: "result-1" } });
    ledger.noteToolResult({
      id: "click",
      name: "browser_click",
      ok: true,
      content: { url: "https://source.example/article", textPreview: "Alpha Atlas" },
    });
    ledger.noteToolCall({ id: "source-snapshot", name: "browser_snapshot", args: {} });
    ledger.noteToolResult({
      id: "source-snapshot",
      name: "browser_snapshot",
      ok: true,
      content: { url: "https://source.example/article", textPreview: "Alpha Atlas verified record" },
    });

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 3,
      structuredRowsCoveredBySources: 1,
      structuredRowsUncovered: ["sheet 1, row 3", "sheet 1, row 4"],
    });
  });

  it("does not let browser history restore previously tainted page evidence", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    ledger.noteToolCall({ id: "form", name: "browser_open", args: { url: "https://source.example/form" } });
    ledger.noteToolResult({
      id: "form",
      name: "browser_open",
      ok: true,
      content: { url: "https://source.example/form", textPreview: "An unrelated form" },
    });
    ledger.noteToolCall({
      id: "type",
      name: "browser_type",
      args: { ref: "field", text: "Alpha Atlas Beta Borough Gamma Gardens" },
    });
    ledger.noteToolResult({ id: "type", name: "browser_type", ok: true });
    ledger.noteToolCall({
      id: "article",
      name: "browser_open",
      args: { url: "https://clean.example/article" },
    });
    ledger.noteToolResult({
      id: "article",
      name: "browser_open",
      ok: true,
      content: { url: "https://clean.example/article", textPreview: "A clean unrelated article" },
    });
    ledger.noteToolCall({ id: "back", name: "browser_navigate", args: { direction: "back" } });
    ledger.noteToolResult({
      id: "back",
      name: "browser_navigate",
      ok: true,
      content: {
        url: "https://source.example/form",
        textPreview: "Alpha Atlas Beta Borough Gamma Gardens",
      },
    });

    expect(ledger.snapshot()).toMatchObject({ structuredRowsCoveredBySources: 0 });
  });

  it("does not let an N-1 draft decide whether an unclassified leading row is structural", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: {
        ...completedSpreadsheet,
        rows: [
          { row: 1, text: "values\tSchema axis\tExternal descriptor", startOffset: 0, totalChars: 38 },
          ...completedSpreadsheet.rows.slice(1),
        ],
      },
    });
    const beforeSource = ledger.snapshot();
    recordSuccessfulSource(ledger, "s1", "Alpha Atlas");
    expect(structuredRowRetrievalProgress(beforeSource, ledger.snapshot(), {
      allowZeroProgress: true,
    })).toBeUndefined();
    recordSuccessfulSource(ledger, "s2", "Beta Borough");
    recordSuccessfulSource(ledger, "s3", "Gamma Gardens");

    expect(ledger.snapshot()).toMatchObject({
      structuredSpreadsheetRows: 4,
      structuredLeadingStructureAmbiguous: true,
    });
    expect(structuredRowEvidenceGate(
      ledger,
      "FINAL ANSWER: first, second, third",
    )).toMatchObject({
      requiresAudit: false,
      requiresMappingAudit: false,
      answerCardinality: 3,
      rowCount: 4,
      coveredRows: 3,
      uncoveredRows: ["sheet 1, row 1"],
    });
    expect(structuredRowEvidenceGate(
      ledger,
      "FINAL ANSWER: first, second, third, fourth, fifth",
    )).toMatchObject({
      // Only N-1 is ambiguous; other observable wrong counts still receive one bounded repair.
      requiresMappingAudit: true,
      answerCardinality: 5,
      rowCount: 4,
    });
    expect(structuredRowDeadlineAuditInstruction(ledger.snapshot())).toBeUndefined();
  });

  it("also fails silent for an unclassified same-arity leading row", () => {
    const ledger = createEvidenceLedger();
    const rows = [
      "values\tSchema axis\tExternal descriptor",
      "values\tAlpha Atlas\tNorth",
      "values\tBeta Borough\tSouth",
    ].map((text, index) => ({
      row: index + 1,
      text,
      startOffset: 0,
      totalChars: text.length,
    }));
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: { ...completedSpreadsheet, rows },
    });
    recordSuccessfulSource(ledger, "s1", "Alpha Atlas");
    recordSuccessfulSource(ledger, "s2", "Beta Borough");

    expect(structuredRowEvidenceGate(ledger, "FINAL ANSWER: first, second")).toMatchObject({
      requiresAudit: false,
      requiresMappingAudit: false,
      answerCardinality: 2,
      rowCount: 3,
    });
  });

  it("builds a payload-free final row ledger audit after a retrieval deadline", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    recordSuccessfulSource(ledger, "s1", "Alpha Atlas");

    const instruction = structuredRowDeadlineAuditInstruction(ledger.snapshot());
    expect(instruction).toContain("private row ledger");
    expect(instruction).toContain("exactly one ledger entry and one output position");
    expect(instruction).toContain("sheet 1, row 3; sheet 1, row 4");
    expect(instruction).not.toContain("Beta Borough");
    expect(instruction).not.toContain("Gamma Gardens");
  });

  it("reports bounded, payload-free row retrieval progress and a tight tool budget", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });

    const before = ledger.snapshot();
    recordSuccessfulSource(ledger, "s1", "Alpha Atlas");
    const after = ledger.snapshot();
    const progress = structuredRowRetrievalProgress(before, after, {
      allowZeroProgress: true,
      remainingToolCalls: 2,
    });

    expect(progress).toMatchObject({
      coverageAdvanced: true,
      complete: false,
      toolBudgetTight: true,
    });
    expect(progress?.modelInstruction).toContain("1 of 3 rows are now covered");
    expect(progress?.modelInstruction).toContain("sheet 1, row 3; sheet 1, row 4");
    expect(progress?.visibleReceipt).toContain("1 of 3 row identifiers covered");
    expect(JSON.stringify(progress)).not.toContain("Alpha Atlas");
    expect(JSON.stringify(progress)).not.toContain("Beta Borough");
    expect(JSON.stringify(progress)).not.toContain("Gamma Gardens");
  });

  it("rate-limits zero-progress advisories and marks row-search completion", () => {
    const ledger = createEvidenceLedger();
    noteSpreadsheetCall(ledger, "sheet", "catalog.xlsx");
    ledger.noteToolResult({
      id: "sheet",
      name: "extract_spreadsheet",
      ok: true,
      content: completedSpreadsheet,
    });
    recordSuccessfulSource(ledger, "s1", "Alpha Atlas");

    const beforeUnrelated = ledger.snapshot();
    recordSuccessfulSource(ledger, "unrelated", "unrelated query");
    const afterUnrelated = ledger.snapshot();
    expect(structuredRowRetrievalProgress(beforeUnrelated, afterUnrelated, {
      allowZeroProgress: true,
    })).toMatchObject({
      coverageAdvanced: false,
      complete: false,
      toolBudgetTight: false,
    });
    expect(structuredRowRetrievalProgress(beforeUnrelated, afterUnrelated, {
      allowZeroProgress: false,
    })).toBeUndefined();

    const beforeComplete = ledger.snapshot();
    recordSuccessfulSource(ledger, "s2", "Beta Borough");
    recordSuccessfulSource(ledger, "s3", "Gamma Gardens");
    const completed = structuredRowRetrievalProgress(beforeComplete, ledger.snapshot(), {
      allowZeroProgress: false,
      remainingToolCalls: 0,
    });
    expect(completed).toMatchObject({
      coverageAdvanced: true,
      complete: true,
      toolBudgetTight: false,
    });
    expect(completed?.modelInstruction).toContain("Stop redundant identifier discovery");
    expect(completed?.modelInstruction).toContain("concrete missing value or source-quality need");
  });
});
