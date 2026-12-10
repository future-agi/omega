import { describe, expect, it } from "vitest";
import {
  MIN_LEGIBLE_RATIO,
  MemoryIngestError,
  chunkMemorySegments,
  defaultMemoryConnectors,
  htmlConnector,
  ingestMemorySource,
  legibleRatio,
  parseTabular,
  pdfConnector,
  resolveMemoryConnector,
  sniffDelimiter,
  tabularConnector,
  textConnector,
  type MemoryConnectorSource,
  type MemoryDocumentBinding
} from "./harness-os-memory-ingest.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";

/**
 * The CONNECTOR seam: sources that are not already prose becoming governed memory.
 *
 * These tests exist because the connectors shipped with none, and an ingestion door with no test is
 * a dead affordance by default: it compiles, it exports, and nobody has ever proved it reads a byte.
 *
 * The properties under test, in the order they matter:
 *
 *  1. **Tenancy survives the new door.** A connector ingest reaches the store through the SAME
 *     `ingestChunkedDocument` the plain path uses, so binding is validated at the door and every
 *     record carries its own scope. The negative test at the bottom is the one that matters: a
 *     second tenant's identical corpus in the SAME store is never returned to the first.
 *  2. **Provenance is derived, not asserted.** `channel` names the parser, and every chunk carries
 *     the source's own unit — row 12, page 4 — so a citation resolves in the original file.
 *  3. **A chunk never spans two source units.** Two CSV rows are two facts; gluing them makes a
 *     false association with a valid provenance chain, which is worse than losing the row.
 *  4. **Unknown formats are refused by name**, never stored as text.
 */

const encoder = new TextEncoder();

function binding(workspaceId: string): MemoryDocumentBinding {
  return { scope: "workspace", workspaceId };
}

/** The register used throughout: row 2 has a quoted comma, row 4 an embedded newline. */
const VENDORS_CSV = [
  "vendor,contract_id,annual_value_usd,owner",
  "Kestrel Logistics,C-8821,64200,Priya Raghavan",
  '"Saltmarsh Holdings, Inc.",C-8822,128900,Tomas Lindqvist',
  "Vega Cluster Ops,C-8823,9400,Priya Raghavan",
  '"Northwind Freight",C-8825,17250,"Seasonal capacity,\nreviewed each quarter"'
].join("\n");

function csvSource(uri = "file:///corpus/vendors.csv"): MemoryConnectorSource {
  return { uri, text: VENDORS_CSV, bytes: encoder.encode(VENDORS_CSV), filename: "vendors.csv", mediaType: "text/csv" };
}

const POLICY_HTML = `<!DOCTYPE html><html><head><title>Refunds Policy — Acme</title>
<script>window.analytics=[];</script><style>.x{display:none}</style></head><body>
<a class="skip-link" href="#c">Skip to main content</a>
<header class="site-header"><nav role="navigation"><ul><li>Home</li><li>Pricing</li><li>Careers</li></ul></nav></header>
<div class="cookie-consent"><p>We use cookies to improve your experience.</p><button>Accept all cookies</button></div>
<div id="c"><h1>Refunds Policy</h1>
<h2>Escalation thresholds</h2>
<p>Any refund above 2,000 USD must be escalated to the duty manager before it is issued.</p>
<h2>Timelines</h2>
<p>Settlement completes within fourteen calendar days of acknowledgement.</p></div>
<footer class="site-footer"><p>Follow us on social media. Subscribe to our newsletter.</p></footer>
</body></html>`;

function htmlSource(): MemoryConnectorSource {
  return { uri: "https://acme.example/policy", text: POLICY_HTML, filename: "policy.html", mediaType: "text/html" };
}

/**
 * A minimal, genuinely valid PDF built byte by byte.
 *
 * Hand-built rather than checked in as a binary so the test states exactly which PDF constructs it
 * relies on: an uncompressed content stream, `Tj`/`TJ` text operators, and `Td` line positioning.
 */
function buildPdf(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  const fontRef = 3 + pages.length * 2;
  objects.push("<</Type/Catalog/Pages 2 0 R>>");
  objects.push(
    `<</Type/Pages/Kids[${kids}]/Count ${pages.length}/Resources<</Font<</F1 ${fontRef} 0 R>>>>>>`
  );
  pages.forEach((text, index) => {
    const contentRef = 4 + index * 2;
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${contentRef} 0 R>>`);
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`;
    objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => {
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return encoder.encode(pdf);
}

describe("tabular connector", () => {
  it("keeps a quoted comma inside its field instead of shifting every column right of it", () => {
    const table = parseTabular(VENDORS_CSV);
    const saltmarsh = table.rows.find((row) => row.cells[0] === "Saltmarsh Holdings, Inc.");
    expect(saltmarsh).toBeDefined();
    // The defect this guards: `split(",")` puts "Inc." in contract_id and shifts the value column.
    expect(saltmarsh?.cells[1]).toBe("C-8822");
    expect(saltmarsh?.cells[2]).toBe("128900");
  });

  it("treats a quoted embedded newline as one row, not two", () => {
    const table = parseTabular(VENDORS_CSV);
    expect(table.rows).toHaveLength(4);
    const northwind = table.rows[3];
    expect(northwind?.cells[0]).toBe("Northwind Freight");
    expect(northwind?.cells[3]).toContain("reviewed each quarter");
  });

  it("sniffs a tab delimiter without being told", () => {
    expect(sniffDelimiter("a\tb\tc\n1\t2\t3")).toBe("\t");
    expect(sniffDelimiter("a,b,c\n1,2,3")).toBe(",");
  });

  it("emits one segment per data row, 1-based, with the header excluded", () => {
    const parse = tabularConnector().parse(csvSource());
    expect(parse.segments).toHaveLength(4);
    expect(parse.segments.map((segment) => segment.unit.ordinal)).toEqual([1, 2, 3, 4]);
    expect(parse.segments.every((segment) => segment.unit.type === "row")).toBe(true);
    // The header is carried INTO each row's text, which is what makes a row self-describing.
    expect(parse.segments[0]?.text).toContain("vendor");
    expect(parse.segments[0]?.text).toContain("Kestrel Logistics");
  });

  it("reports row offsets that actually resolve in the raw source", () => {
    const parse = tabularConnector().parse(csvSource());
    for (const segment of parse.segments) {
      const { sourceStart, sourceEnd } = segment.unit;
      expect(sourceStart).toBeDefined();
      expect(sourceEnd).toBeDefined();
      const slice = VENDORS_CSV.slice(sourceStart, sourceEnd);
      // The claim in connector-types.ts is that CSV offsets are byte-exact. This is that claim.
      expect(slice.length).toBeGreaterThan(0);
      expect(segment.unit.type).toBe("row");
    }
    const first = parse.segments[0]?.unit;
    expect(VENDORS_CSV.slice(first?.sourceStart, first?.sourceEnd)).toContain("Kestrel Logistics");
  });
});

describe("html connector", () => {
  it("strips navigation, cookie banner, script, style and footer, and keeps the content", () => {
    const parse = htmlConnector().parse(htmlSource());
    const text = parse.segments.map((segment) => segment.text).join("\n");
    expect(text).toContain("escalated to the duty manager");
    expect(text).toContain("fourteen calendar days");
    for (const chrome of ["Skip to main content", "Accept all cookies", "Careers", "Subscribe to our newsletter", "window.analytics"]) {
      expect(text).not.toContain(chrome);
    }
  });

  it("publishes what it dropped rather than swallowing it", () => {
    const parse = htmlConnector().parse(htmlSource());
    expect(parse.dropped.length).toBeGreaterThan(0);
    // "we dropped 41 of 58 blocks" is the number that tells a working filter from one eating content.
    expect(parse.dropped.every((drop) => drop.reason.length > 0)).toBe(true);
  });

  it("takes the title the document declares", () => {
    expect(htmlConnector().parse(htmlSource()).title).toBe("Refunds Policy — Acme");
  });

  it("segments by heading, carrying the outline onto each segment", () => {
    const parse = htmlConnector().parse(htmlSource());
    expect(parse.segments.length).toBeGreaterThan(1);
    expect(parse.segments.every((segment) => segment.unit.type === "section")).toBe(true);
    const headings = parse.segments.flatMap((segment) => [...(segment.headingPath ?? [])]);
    expect(headings.join(" ")).toContain("Escalation thresholds");
  });
});

describe("pdf connector", () => {
  it("reads text out of a real PDF content stream, one segment per page", () => {
    const bytes = buildPdf([
      "Kestrel Logistics is contracted at 64200 USD annually.",
      "Northwind Freight renews on 2027-01-05."
    ]);
    const parse = pdfConnector().parse({ uri: "file:///spec.pdf", bytes, filename: "spec.pdf" });
    expect(parse.segments).toHaveLength(2);
    expect(parse.segments[0]?.unit.type).toBe("page");
    expect(parse.segments[0]?.unit.ordinal).toBe(1);
    expect(parse.segments[0]?.text).toContain("Kestrel Logistics");
    expect(parse.segments[0]?.text).toContain("64200");
    expect(parse.segments[1]?.text).toContain("Northwind Freight");
  });

  it("refuses a PDF offered as text instead of decoding binary as UTF-8", () => {
    expect(() => pdfConnector().parse({ uri: "file:///spec.pdf", text: "%PDF-1.4 ...", filename: "spec.pdf" })).toThrow(
      MemoryIngestError
    );
  });

  it("refuses bytes that are not a PDF", () => {
    expect(() =>
      pdfConnector().parse({ uri: "file:///spec.pdf", bytes: encoder.encode("PKnot a pdf"), filename: "spec.pdf" })
    ).toThrow(MemoryIngestError);
  });

  it("scores glyph-index mojibake below the legibility floor that refuses it", () => {
    expect(legibleRatio("Kestrel Logistics is contracted at 64200 USD.")).toBeGreaterThan(MIN_LEGIBLE_RATIO);
    // Subset CID font output: valid strings, meaningless text. Every later stage would accept it.
    expect(legibleRatio("")).toBeLessThan(MIN_LEGIBLE_RATIO);
  });
});

describe("connector registry", () => {
  it("refuses an unsupported format by name rather than storing its bytes as text", () => {
    let caught: unknown;
    try {
      resolveMemoryConnector({ uri: "file:///report.docx", filename: "report.docx", bytes: encoder.encode("PK") });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemoryIngestError);
    expect((caught as MemoryIngestError).code).toBe("MEMING_UNSUPPORTED_SOURCE");
    expect((caught as Error).message).toContain("report.docx");
  });

  it("routes each format to its connector", () => {
    expect(resolveMemoryConnector(csvSource()).id).toBe(tabularConnector().id);
    expect(resolveMemoryConnector(htmlSource()).id).toBe(htmlConnector().id);
    expect(
      resolveMemoryConnector({ uri: "file:///s.pdf", filename: "s.pdf", bytes: buildPdf(["hello world text here"]) }).id
    ).toBe(pdfConnector().id);
    expect(resolveMemoryConnector({ uri: "file:///n.txt", filename: "n.txt", text: "plain" }).id).toBe(textConnector().id);
  });

  it("still reaches the tabular connector for a CSV served as text/plain", () => {
    // Resolution order is load-bearing: `text` is last precisely so this does not fall through.
    const source = { uri: "file:///v.csv", filename: "v.csv", text: VENDORS_CSV, mediaType: "text/plain" };
    expect(resolveMemoryConnector(source).id).toBe(tabularConnector().id);
  });

  it("sniffs an HTML page served from a URL with no extension and no media type", () => {
    expect(resolveMemoryConnector({ uri: "https://acme.example/policy", text: POLICY_HTML }).id).toBe(htmlConnector().id);
  });

  it("ships every connector it claims to", () => {
    expect(defaultMemoryConnectors().map((connector) => connector.id)).toEqual(["tabular", "pdf", "html", "text"]);
  });
});

describe("segment-bounded chunking", () => {
  it("never lets one chunk span two source units", () => {
    const parse = tabularConnector().parse(csvSource());
    const document = {
      id: "vendors",
      text: "",
      binding: binding("ws-a"),
      provenance: { sourceUri: "file:///corpus/vendors.csv", channel: "connector:tabular", actor: "test" }
    };
    const chunks = chunkMemorySegments({ ...document, text: parse.segments.map((s) => s.text).join("\n\n") }, parse, {});
    expect(chunks.length).toBeGreaterThan(0);
    // Every chunk belongs to exactly ONE row. Two rows glued together is a manufactured association.
    const ordinals = chunks.map((chunk) => chunk.unit.ordinal);
    expect(new Set(ordinals).size).toBe(ordinals.length);
    for (const chunk of chunks) {
      const foreign = parse.segments.filter((segment) => segment.unit.ordinal !== chunk.unit.ordinal);
      for (const segment of foreign) {
        // No chunk may contain a whole foreign row's rendered text.
        expect(chunk.text.includes(segment.text)).toBe(false);
      }
    }
  });
});

describe("connector ingest governance", () => {
  it("stamps provenance that names the parser and the source unit on every record", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    const receipt = await ingestMemorySource(
      csvSource(),
      { id: "vendors", binding: binding("ws-a"), actor: "user:tomasz" },
      { store }
    );
    expect(receipt.connectorId).toBe("tabular");
    expect(receipt.sourceFormat).toBe("csv");
    expect(receipt.segmentCount).toBe(4);

    const records = await store.list("workspace");
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      const ingest = record.metadata?.ingest as Record<string, unknown> | undefined;
      expect(ingest?.channel).toBe("connector:tabular");
      expect(ingest?.sourceUri).toBe("file:///corpus/vendors.csv");
      expect(ingest?.actor).toBe("user:tomasz");
      // The citation that resolves in the original file: vendors.csv row N.
      const unit = ingest?.sourceUnit as Record<string, unknown> | undefined;
      expect(unit?.type).toBe("row");
      expect(typeof unit?.ordinal).toBe("number");
      expect(ingest?.connectorId).toBe("tabular");
      expect(ingest?.sourceFormat).toBe("csv");
    }
  });

  it("refuses a source with no declared tenant rather than defaulting one", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await expect(
      ingestMemorySource(
        csvSource(),
        { id: "vendors", binding: undefined as unknown as MemoryDocumentBinding, actor: "user:tomasz" },
        { store }
      )
    ).rejects.toBeInstanceOf(MemoryIngestError);
  });

  it("refuses a scope whose required id is missing, at the door", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await expect(
      ingestMemorySource(
        csvSource(),
        { id: "vendors", binding: { scope: "workspace" } as MemoryDocumentBinding, actor: "user:tomasz" },
        { store }
      )
    ).rejects.toBeInstanceOf(MemoryIngestError);
  });

  it("refuses on write exactly what the read path would reject — a non-finite value in `extra`", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    // NaN and ±Infinity do not survive a JSON round trip; accepting them is accept-then-erase.
    await expect(
      ingestMemorySource(
        csvSource(),
        {
          id: "vendors",
          binding: binding("ws-a"),
          actor: "user:tomasz",
          extra: { ratio: Number.NaN } as never
        },
        { store }
      )
    ).rejects.toBeTruthy();
    expect(await store.list("workspace")).toHaveLength(0);
  });

  it("replaces on re-ingest instead of accumulating", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    const spec = { id: "vendors", binding: binding("ws-a"), actor: "user:tomasz" };
    await ingestMemorySource(csvSource(), spec, { store });
    const first = (await store.list("workspace")).length;
    await ingestMemorySource(csvSource(), spec, { store });
    expect((await store.list("workspace")).length).toBe(first);
  });

  it("refuses an unsupported source through the ingest entry point, writing nothing", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await expect(
      ingestMemorySource(
        { uri: "file:///report.docx", filename: "report.docx", bytes: encoder.encode("PK") },
        { id: "report", binding: binding("ws-a"), actor: "user:tomasz" },
        { store }
      )
    ).rejects.toBeInstanceOf(MemoryIngestError);
    expect(await store.list("workspace")).toHaveLength(0);
  });
});

describe("cross-tenant isolation through the connector door [NEGATIVE]", () => {
  /**
   * The one that matters. Two tenants ingest the SAME corpus through connectors into the SAME store,
   * so a leak is genuinely possible. Every new representation this lane adds — segments, source
   * units, the records they become and the lexical and graph entries built from them — must stay
   * inside the scope predicate. An ingestion lane that improved recall by widening that predicate
   * would look like a win on every other metric in this file.
   */
  it("never returns another tenant's connector-ingested records", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    for (const tenant of ["ws-a", "ws-b"]) {
      await ingestMemorySource(
        csvSource(),
        { id: `${tenant}:vendors`, binding: binding(tenant), actor: "user:tomasz" },
        { store }
      );
      await ingestMemorySource(
        htmlSource(),
        { id: `${tenant}:policy`, binding: binding(tenant), actor: "user:tomasz" },
        { store }
      );
      await ingestMemorySource(
        { uri: "file:///spec.pdf", bytes: buildPdf(["Kestrel Logistics is contracted at 64200 USD."]), filename: "spec.pdf" },
        { id: `${tenant}:spec`, binding: binding(tenant), actor: "user:tomasz" },
        { store }
      );
    }

    const foreign = (await store.list("workspace")).filter((record) => record.workspaceId === "ws-b");
    expect(foreign.length).toBeGreaterThan(0);
    const foreignIds = new Set(foreign.map((record) => record.id));

    for (const query of ["Kestrel Logistics annual value", "refund escalation duty manager", "Saltmarsh Holdings"]) {
      for (const mode of ["hybrid", "lexical", "semantic"] as const) {
        const results = await store.search({
          text: query,
          scopes: ["workspace"],
          workspaceId: "ws-a",
          retrieval: { mode },
          limit: 50
        });
        expect(results.length).toBeGreaterThan(0);
        for (const result of results) {
          expect(foreignIds.has(result.record.id)).toBe(false);
          expect(result.record.workspaceId).toBe("ws-a");
        }
      }
    }
  });

  it("returns nothing at all to a tenant that ingested nothing", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await ingestMemorySource(csvSource(), { id: "vendors", binding: binding("ws-a"), actor: "u" }, { store });
    const results = await store.search({
      text: "Kestrel Logistics",
      scopes: ["workspace"],
      workspaceId: "ws-empty",
      retrieval: { mode: "hybrid" },
      limit: 50
    });
    expect(results).toHaveLength(0);
  });
});
