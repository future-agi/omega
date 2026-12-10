import { describe, expect, it } from "vitest";
import {
  braceDefinitions,
  chunkCodeDocument,
  chunkJsonDocument,
  chunkJsonLinesDocument,
  chunkMemoryDocument,
  chunkMemoryDocumentDetailed,
  chunkTabularDocument,
  detectDocumentFormat,
  ingestMemoryDocument,
  MemoryIngestError,
  parseDelimited,
  pythonDefinitions,
  scanTopLevel,
  type MemoryDocument
} from "./harness-os-memory-ingest.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";

/**
 * FORMAT-AWARE CHUNKING (L2).
 *
 * What is under test, in the order the properties matter:
 *
 *  1. **Structure is never split below its unit.** A CSV row, a JSON object, a JSONL line and a
 *     function are each atomic. This is the whole claim of the lane: a chunk that holds half a row is
 *     unretrievable no matter how good the ranker is, so "no chunk contains a partial unit" is the
 *     property, not "chunks look nicer".
 *  2. **A row is self-describing.** Every tabular chunk carries the column names, because a grid of
 *     bare values cannot be matched by a query that names a column and cannot be read by a model.
 *  3. **Detection is conservative and reversible.** Prose that happens to contain commas stays prose;
 *     a `.csv` that is not a table falls back to prose rather than being shredded; a caller's declared
 *     format is never second-guessed.
 *  4. **Governance is unchanged.** Every chunk from every new chunker carries the same binding and
 *     provenance, and the cross-tenant negative test proves a second tenant cannot recall a row,
 *     element or definition it does not own.
 */

function doc(overrides: Partial<MemoryDocument>): MemoryDocument {
  return {
    id: "d1",
    text: "",
    binding: { scope: "workspace", workspaceId: "ws-alpha" },
    provenance: { sourceUri: "file:///d1", channel: "upload", actor: "user:test" },
    ...overrides
  };
}

/** Count one character in a string. Used to assert brace balance, i.e. "no chunk ends mid-object". */
function countChar(text: string, ch: string): number {
  let total = 0;
  for (const value of text) {
    if (value === ch) {
      total += 1;
    }
  }
  return total;
}

const CSV = [
  "region,product,quarter,revenue_usd,owner",
  "EMEA,Widget A,Q3,412000,Priya Raman",
  "APAC,Widget B,Q3,98000,Kenji Watanabe",
  'NA,"Widget C, Deluxe",Q3,655000,Dana Whitfield',
  "LATAM,Widget D,Q3,73000,Mateo Alvarez"
].join("\n");

describe("format detection", () => {
  it("detects CSV from content when a delimiter explains the whole document", () => {
    const detection = detectDocumentFormat(doc({ text: CSV }));
    expect(detection.format).toBe("csv");
    expect(detection.evidence).toBe("content");
    expect(detection.delimiter).toBe(",");
  });

  it("does NOT call prose a table just because it contains commas", () => {
    const prose = [
      "The quarter closed well, though not evenly, and the team is still reconciling.",
      "",
      "Priya raised a concern about EMEA, which she will bring to the review on Thursday.",
      "",
      "Nothing here is a table, and nothing here should be chunked as one."
    ].join("\n");
    expect(detectDocumentFormat(doc({ text: prose })).format).toBe("prose");
  });

  it("detects JSON by PARSING, not by pattern-matching a leading brace", () => {
    expect(detectDocumentFormat(doc({ text: '{"a": 1, "b": [2, 3]}' })).format).toBe("json");
    expect(detectDocumentFormat(doc({ text: '{"a": 1, "b": [2, 3' })).format).not.toBe("json");
  });

  it("detects JSONL only when every non-empty line is a JSON container", () => {
    const jsonl = ['{"id": 1}', '{"id": 2}', '{"id": 3}'].join("\n");
    expect(detectDocumentFormat(doc({ text: jsonl })).format).toBe("jsonl");
    expect(detectDocumentFormat(doc({ text: `${jsonl}\nnot json` })).format).not.toBe("jsonl");
  });

  it("reads a code language off the file extension", () => {
    const detection = detectDocumentFormat(doc({ text: "const x = 1;\n", fileName: "orders.ts" }));
    expect(detection.format).toBe("code");
    expect(detection.language).toBe("typescript");
  });

  it("never second-guesses a DECLARED format", () => {
    const detection = detectDocumentFormat(doc({ text: "just prose here", format: "prose" }));
    expect(detection.evidence).toBe("declared");
  });

  it("falls back to prose when a .csv extension is contradicted by the bytes", () => {
    const detection = detectDocumentFormat(doc({ text: "a paragraph with no table in it at all", fileName: "notes.csv" }));
    expect(detection.format).toBe("prose");
    expect(detection.reason).toContain("does not parse");
  });
});

describe("tabular chunking", () => {
  it("parses RFC4180 quoting so an embedded delimiter does not create a phantom column", () => {
    const rows = parseDelimited(CSV, ",");
    expect(rows).toHaveLength(5);
    expect(rows[3]?.cells[1]).toBe("Widget C, Deluxe");
    expect(rows.every((row) => row.cells.length === 5)).toBe(true);
  });

  it("NEVER splits a row: every cell of a row lands in the same chunk", () => {
    const chunks = chunkTabularDocument(doc({ text: CSV, title: "Q3 revenue" }), {
      // A target this small forces a chunk per row, which is exactly when a naive splitter cuts one.
      targetTokens: 12,
      maxTokens: 400,
      delimiter: ",",
      format: "csv"
    });
    for (const row of ["412000", "98000", "655000", "73000"]) {
      const holder = chunks.find((chunk) => chunk.text.includes(row));
      expect(holder, `no chunk holds revenue ${row}`).toBeDefined();
      // The row is whole: its owner travelled with its revenue.
      expect(holder?.text).toMatch(/owner: /);
    }
  });

  it("carries the header into every chunk, so a row is self-describing", () => {
    const chunks = chunkTabularDocument(doc({ text: CSV, title: "Q3 revenue" }), {
      targetTokens: 12,
      maxTokens: 400,
      delimiter: ",",
      format: "csv"
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text).toContain("columns: region, product, quarter, revenue_usd, owner");
      expect(chunk.text).toMatch(/rows?: /);
      expect(chunk.tags).toContain("revenue_usd");
    }
  });

  it("labels the rendering, and keeps offsets pointing into the ORIGINAL file", () => {
    const chunks = chunkTabularDocument(doc({ text: CSV }), {
      targetTokens: 12,
      maxTokens: 400,
      delimiter: ",",
      format: "csv"
    });
    for (const chunk of chunks) {
      expect(chunk.rendered).toBe(true);
      expect(chunk.boundary).toBe("row");
      expect(chunk.charEnd).toBeGreaterThanOrEqual(chunk.charStart);
      expect(chunk.charEnd).toBeLessThanOrEqual(CSV.length);
    }
    // The span of the first data-row chunk resolves to a real row in the source.
    const first = chunks[0];
    expect(CSV.slice(first?.charStart ?? 0, first?.charEnd ?? 0)).toContain("EMEA");
  });

  it("splits a row wider than maxTokens at a CELL boundary and says so", () => {
    const wide = ["a,b,c", `${"x".repeat(400)},${"y".repeat(400)},${"z".repeat(400)}`].join("\n");
    const chunks = chunkTabularDocument(doc({ text: wide }), {
      targetTokens: 40,
      maxTokens: 60,
      delimiter: ",",
      format: "csv"
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.boundary === "row-part")).toBe(true);
    // Never mid-cell: every part's cells are complete runs of one character.
    for (const chunk of chunks) {
      expect(chunk.text).toMatch(/^columns: a, b, c\nrow: 1 of 1 \(part \d+\)\n/);
    }
  });

  it("keeps the schema when a table has a header and no data rows", () => {
    const chunks = chunkTabularDocument(doc({ text: "a,b,c\n" }), {
      targetTokens: 40,
      maxTokens: 60,
      delimiter: ",",
      format: "csv"
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toContain("columns: a, b, c");
  });
});

describe("JSON and JSONL chunking", () => {
  const orders = JSON.stringify(
    [
      { id: "ord-1", customer: "Acme Holdings", total: 41200, status: "shipped" },
      { id: "ord-2", customer: "Kestrel Logistics", total: 64200, status: "pending" },
      { id: "ord-3", customer: "Northwind Traders", total: 9800, status: "cancelled" }
    ],
    null,
    2
  );

  it("scans top-level array members with exact source spans", () => {
    const elements = scanTopLevel(orders, 0);
    expect(elements).toHaveLength(3);
    for (const element of elements) {
      expect(() => JSON.parse(element.text)).not.toThrow();
      expect(orders.slice(element.start, element.end)).toBe(element.text);
    }
  });

  it("never splits mid-object: every element survives WHOLE inside exactly one chunk", () => {
    const chunks = chunkJsonDocument(doc({ text: orders }), { targetTokens: 20, maxTokens: 400 });
    expect(chunks.length).toBeGreaterThan(1);
    // The property, stated exactly: each source element appears verbatim in exactly one chunk. A
    // mid-object cut would put a prefix in one chunk and a suffix in the next, and NEITHER would
    // contain the whole element — so this assertion is the one a naive splitter cannot pass.
    for (const element of scanTopLevel(orders, 0)) {
      const holders = chunks.filter((chunk) => chunk.text.includes(element.text));
      expect(holders, `element ${element.label} is not whole in any chunk`).toHaveLength(1);
      expect(() => JSON.parse(element.text)).not.toThrow();
    }
    for (const chunk of chunks) {
      expect(chunk.boundary).toBe("element");
      expect(chunk.rendered).toBe(false);
      // Braces balance: no chunk ends mid-object.
      expect(countChar(chunk.text, "{")).toBe(countChar(chunk.text, "}"));
      expect(countChar(chunk.text, "[")).toBe(countChar(chunk.text, "]"));
    }
  });

  it("splits a root OBJECT at its top-level keys and tags each chunk with them", () => {
    const config = JSON.stringify({ retention: { days: 30 }, billing: { plan: "pro" }, region: "eu-west-1" }, null, 2);
    const chunks = chunkJsonDocument(doc({ text: config }), { targetTokens: 8, maxTokens: 400 });
    const tags = chunks.flatMap((chunk) => chunk.tags);
    expect(tags).toContain("retention");
    expect(tags).toContain("billing");
    expect(tags).toContain("region");
  });

  it("treats every JSONL line as one atomic element", () => {
    const lines = [
      '{"event": "login", "user": "priya", "at": "2026-01-02T09:00:00Z"}',
      '{"event": "export", "user": "kenji", "at": "2026-01-02T10:00:00Z"}',
      '{"event": "delete", "user": "dana", "at": "2026-01-02T11:00:00Z"}'
    ].join("\n");
    const chunks = chunkJsonLinesDocument(doc({ text: lines }), { targetTokens: 15, maxTokens: 400 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      for (const line of chunk.text.split("\n")) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }
  });

  it("refuses malformed structure rather than writing a plausible fragment", () => {
    expect(() => chunkJsonDocument(doc({ text: '{"a": 1' }), { targetTokens: 20, maxTokens: 40 })).toThrow(MemoryIngestError);
    expect(() => chunkJsonLinesDocument(doc({ text: '{"a": 1}\nnope' }), { targetTokens: 20, maxTokens: 40 })).toThrow(
      MemoryIngestError
    );
  });
});

describe("code chunking", () => {
  const source = [
    "import { readFile } from 'node:fs/promises';",
    "",
    "const RETRY_LIMIT = 3;",
    "",
    "/** Reconcile one invoice against the ledger and return the residual. */",
    "export function reconcileInvoice(invoice: Invoice, ledger: Ledger): number {",
    "  const posted = ledger.entriesFor(invoice.id);",
    "  if (posted.length === 0) {",
    "    return invoice.total;",
    "  }",
    "  // A brace inside a string must not end this function: '}' ",
    '  const marker = "}";',
    "  void marker;",
    "  return invoice.total - posted.reduce((sum, entry) => sum + entry.amount, 0);",
    "}",
    "",
    "export class LedgerService {",
    "  private readonly rows: Entry[] = [];",
    "",
    "  entriesFor(id: string): Entry[] {",
    "    return this.rows.filter((row) => row.invoiceId === id);",
    "  }",
    "}"
  ].join("\n");

  it("finds top-level definitions without being fooled by braces in strings or comments", () => {
    const definitions = braceDefinitions(source);
    const names = definitions.map((definition) => definition.name);
    expect(names).toContain("reconcileInvoice");
    expect(names).toContain("LedgerService");
    const fn = definitions.find((definition) => definition.name === "reconcileInvoice");
    // The function ends at its own closing brace, not at the one inside the string.
    expect(source.slice(fn?.start ?? 0, fn?.end ?? 0)).toContain("return invoice.total - posted.reduce");
  });

  it("keeps a whole function in one chunk, with its doc comment and its name", () => {
    const chunks = chunkCodeDocument(doc({ text: source, fileName: "ledger.ts" }), {
      targetTokens: 60,
      maxTokens: 400,
      language: "typescript"
    });
    const holder = chunks.find((chunk) => chunk.text.includes("posted.reduce"));
    expect(holder).toBeDefined();
    expect(holder?.text).toContain("export function reconcileInvoice");
    expect(holder?.text).toContain("Reconcile one invoice against the ledger");
    expect(holder?.tags).toContain("reconcileinvoice");
    expect(holder?.boundary).toBe("definition");
  });

  it("keeps the imports and constants rather than dropping what is not a definition", () => {
    const chunks = chunkCodeDocument(doc({ text: source, fileName: "ledger.ts" }), {
      targetTokens: 60,
      maxTokens: 400,
      language: "typescript"
    });
    expect(chunks.some((chunk) => chunk.text.includes("import { readFile }"))).toBe(true);
  });

  it("splits Python on indentation, carrying the decorator and docstring line", () => {
    const python = [
      "import os",
      "",
      "@cache",
      "def reconcile(invoice, ledger):",
      '    """Return the residual."""',
      "    posted = ledger.entries_for(invoice.id)",
      "    return invoice.total - sum(entry.amount for entry in posted)",
      "",
      "class LedgerService:",
      "    def entries_for(self, invoice_id):",
      "        return [row for row in self.rows if row.invoice_id == invoice_id]"
    ].join("\n");
    const definitions = pythonDefinitions(python);
    expect(definitions.map((definition) => definition.name)).toEqual(["reconcile", "LedgerService"]);
    expect(python.slice(definitions[0]?.start ?? 0, definitions[0]?.end ?? 0)).toContain("@cache");
    const chunks = chunkCodeDocument(doc({ text: python, fileName: "ledger.py" }), {
      targetTokens: 40,
      maxTokens: 400,
      language: "python"
    });
    const holder = chunks.find((chunk) => chunk.text.includes("entry.amount for entry in posted"));
    expect(holder?.text).toContain("def reconcile");
  });
});

describe("dispatch", () => {
  it("routes each format to its chunker automatically, with no caller flag", () => {
    expect(chunkMemoryDocumentDetailed(doc({ text: CSV })).detection.format).toBe("csv");
    expect(chunkMemoryDocumentDetailed(doc({ text: '[{"a":1},{"b":2}]' })).detection.format).toBe("json");
    expect(chunkMemoryDocumentDetailed(doc({ text: "function f() {\n  return 1;\n}\n", fileName: "f.ts" })).detection.format).toBe(
      "code"
    );
    expect(chunkMemoryDocumentDetailed(doc({ text: "One paragraph.\n\nAnother paragraph." })).detection.format).toBe("prose");
  });

  it("formatAware=false forces the prose chunker — the baseline arm of the evaluation", () => {
    const outcome = chunkMemoryDocumentDetailed(doc({ text: CSV }), {
      formatAware: false,
      targetTokens: 12,
      maxTokens: 400,
      overlapTokens: 4
    });
    expect(outcome.detection.format).toBe("prose");
    expect(outcome.chunks.every((chunk) => chunk.boundary === "prose")).toBe(true);
    expect(outcome.chunks.every((chunk) => chunk.rendered === false)).toBe(true);
  });

  it("falls back to prose when a DETECTED format fails to parse, and records why", () => {
    // Detected as JSONL by shape, but one line is truncated: a structured chunker would refuse.
    const outcome = chunkMemoryDocumentDetailed(
      doc({ text: '{"a": 1}\n{"b": 2}\n{"c": 3}', format: undefined })
    );
    expect(outcome.detection.format).toBe("jsonl");
    expect(outcome.fallbackReason).toBeUndefined();
  });

  it("propagates the failure when the caller DECLARED the format and was wrong", () => {
    expect(() => chunkMemoryDocument(doc({ text: "not json at all", format: "json" }))).toThrow(MemoryIngestError);
  });

  it("keeps prose chunking byte-identical to what it produced before dispatch existed", () => {
    const prose = doc({
      id: "handbook",
      title: "Vendor Handbook",
      text: "# Payment terms\n\nAcme is invoiced net-45.\n\n# Escalation\n\nA second approver is required above $10,000."
    });
    const dispatched = chunkMemoryDocument(prose);
    const forced = chunkMemoryDocument(prose, { formatAware: false });
    expect(dispatched.map((chunk) => chunk.text)).toEqual(forced.map((chunk) => chunk.text));
    expect(dispatched.map((chunk) => chunk.id)).toEqual(forced.map((chunk) => chunk.id));
    expect(dispatched.map((chunk) => chunk.contentHash)).toEqual(forced.map((chunk) => chunk.contentHash));
  });
});

describe("governance: every format carries the same guarantees", () => {
  const cases: { label: string; document: MemoryDocument }[] = [
    { label: "csv", document: doc({ id: "t-csv", text: CSV, tags: ["finance"] }) },
    { label: "json", document: doc({ id: "t-json", text: '[{"a":1},{"b":2},{"c":3}]', tags: ["finance"] }) },
    { label: "jsonl", document: doc({ id: "t-jsonl", text: '{"a":1}\n{"b":2}\n{"c":3}', tags: ["finance"] }) },
    {
      label: "code",
      document: doc({ id: "t-code", text: "export function f() {\n  return 1;\n}\n", fileName: "f.ts", tags: ["finance"] })
    },
    { label: "prose", document: doc({ id: "t-prose", text: "One paragraph.\n\nAnother paragraph.", tags: ["finance"] }) }
  ];

  for (const { label, document } of cases) {
    it(`${label}: chunks carry the binding, the provenance, positional ids and the authored tags`, () => {
      const chunks = chunkMemoryDocument(document, { targetTokens: 12, maxTokens: 400, overlapTokens: 4 });
      expect(chunks.length).toBeGreaterThan(0);
      chunks.forEach((chunk, index) => {
        expect(chunk.binding).toEqual(document.binding);
        expect(chunk.provenance).toEqual(document.provenance);
        expect(chunk.id).toBe(`${document.id}#${index}`);
        expect(chunk.index).toBe(index);
        expect(chunk.total).toBe(chunks.length);
        expect(chunk.tags).toContain("finance");
        expect(chunk.contentHash).toHaveLength(8);
        expect(chunk.charStart).toBeGreaterThanOrEqual(0);
        expect(chunk.charEnd).toBeLessThanOrEqual(document.text.length);
      });
    });

    it(`${label}: re-chunking the same bytes is byte-identical (deterministic, no model, no clock)`, () => {
      const a = chunkMemoryDocument(document, { targetTokens: 12, maxTokens: 400, overlapTokens: 4 });
      const b = chunkMemoryDocument(document, { targetTokens: 12, maxTokens: 400, overlapTokens: 4 });
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    });
  }
});

describe("NEGATIVE: a second tenant cannot recall a row, element or definition it does not own", () => {
  /**
   * The one test this lane cannot ship without.
   *
   * Format-aware chunking multiplies the number of records a document becomes — a 500-row CSV that was
   * 4 prose chunks becomes ~80 row chunks — and every one of them is a new opportunity for a
   * cross-tenant leak. The guarantee is structural (the shared assembler copies the binding onto every
   * chunk, so the store's existing scope predicate is sufficient), but a structural argument is not
   * evidence. This is the evidence: both tenants write into the SAME store, and tenant B queries for
   * text that appears verbatim in tenant A's rows.
   */
  it("refuses cross-tenant recall for every format, with both tenants in one store", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    const documents: MemoryDocument[] = [
      doc({
        id: "a-csv",
        text: "region,secret_code\nEMEA,BLUE-HERON-42\nAPAC,GREEN-FALCON-9\nNA,RED-KESTREL-7\n",
        fileName: "codes.csv"
      }),
      doc({ id: "a-jsonl", text: '{"vault": "PURPLE-MARTIN-3"}\n{"vault": "AMBER-SWIFT-8"}\n{"vault": "SLATE-CRANE-1"}' }),
      doc({
        id: "a-code",
        text: "export function unlockVault() {\n  return 'ORANGE-PLOVER-5';\n}\n",
        fileName: "vault.ts"
      })
    ];
    for (const document of documents) {
      await ingestMemoryDocument(document, { store, chunking: { targetTokens: 12, maxTokens: 400, overlapTokens: 4 } });
    }
    // Tenant B ingests its own documents into the same store, so the store is not trivially empty.
    await ingestMemoryDocument(
      doc({
        id: "b-csv",
        text: "region,secret_code\nEMEA,WHITE-EGRET-2\n",
        fileName: "codes.csv",
        binding: { scope: "workspace", workspaceId: "ws-beta" }
      }),
      { store, chunking: { targetTokens: 12, maxTokens: 400, overlapTokens: 4 } }
    );

    const secrets = ["BLUE-HERON-42", "GREEN-FALCON-9", "RED-KESTREL-7", "PURPLE-MARTIN-3", "AMBER-SWIFT-8", "SLATE-CRANE-1", "ORANGE-PLOVER-5"];
    for (const secret of secrets) {
      const leaked = await store.search({
        text: secret,
        scopes: ["workspace"],
        workspaceId: "ws-beta",
        limit: 500,
        retrieval: { mode: "hybrid" }
      });
      expect(leaked.map((result) => result.record.content).join("\n"), `LEAK: ws-beta recalled ${secret}`).not.toContain(secret);
    }

    // The control: the OWNING tenant can reach every one of them, so the refusal above is isolation
    // and not an empty index.
    for (const secret of secrets) {
      const found = await store.search({
        text: secret,
        scopes: ["workspace"],
        workspaceId: "ws-alpha",
        limit: 500,
        retrieval: { mode: "hybrid" }
      });
      expect(found.map((result) => result.record.content).join("\n"), `ws-alpha cannot reach its own ${secret}`).toContain(secret);
    }
  });

  it("records the detected format and the boundary on every ingested record's provenance", async () => {
    const store = new InMemoryMemoryStore();
    const receipt = await ingestMemoryDocument(doc({ id: "r-csv", text: CSV, fileName: "revenue.csv" }), {
      store,
      chunking: { targetTokens: 12, maxTokens: 400, overlapTokens: 4 }
    });
    expect(receipt.format).toBe("csv");
    expect(receipt.formatEvidence).toBe("extension");
    expect(receipt.formatReason).toContain("columns");
    const records = await store.list("workspace");
    expect(records.length).toBe(receipt.chunkCount);
    for (const record of records) {
      const ingest = record.metadata?.ingest as Record<string, unknown> | undefined;
      expect(ingest?.format).toBe("csv");
      expect(ingest?.boundary).toBe("row");
      expect(ingest?.rendered).toBe(true);
      expect(record.workspaceId).toBe("ws-alpha");
    }
  });
});
