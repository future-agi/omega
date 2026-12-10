import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MemoryIngestError,
  crawlPuller,
  crawlSite,
  databasePuller,
  detectBoilerplate,
  extractCrawlLinks,
  feedDocumentId,
  httpCrawlFetch,
  ingestMemoryDocument,
  ingestMemoryFeed,
  nodeSqliteClient,
  normalizeCrawlUrl,
  parseDatabaseRows,
  parseRobots,
  renderDatabaseValue,
  robotsAllows,
  type MemoryCrawlFetch,
  type MemoryCrawlResponse,
  type MemoryDocumentBinding,
  type MemorySourcePuller
} from "./harness-os-memory-ingest.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";

/**
 * LIVE SOURCES: a database and a website becoming governed memory.
 *
 * These are the two doors the layer did not have, and the two the comparison with cognee was
 * honestly LOSING on. A connector that half-works is a dead affordance and this product has paid
 * for those before, so the bar here is behavioural: a REAL SQLite database is queried through the
 * shipped adapter, and a REAL HTTP server is crawled through the shipped `fetch` transport. Nothing
 * on the happy path is exercised only by a stub that agrees with the implementation by
 * construction.
 *
 * The properties, in the order they matter:
 *
 *  1. **Tenancy, both directions.** A second tenant's identical corpus lives in the SAME store and
 *     is never returned to the first (a READ leak), and a second tenant's sync of the same source
 *     never deletes the first's records (a WRITE leak — which no read-side sweep can see, and which
 *     this lane found at 89abd826 and fixed).
 *  2. **Provenance resolves to the SOURCE.** A row cites `vendor_id=C-8821`, not "row 12 of some
 *     export"; a page cites its canonical URL. Both survive re-ordering and re-sync.
 *  3. **Chrome never becomes memory** — including the template blocks a single page cannot identify.
 *  4. **Refusals are by name.** Binary is never decoded as text; robots.txt is honoured; a non-HTML
 *     response is skipped rather than parsed as HTML.
 */

function binding(workspaceId: string): MemoryDocumentBinding {
  return { scope: "workspace", workspaceId };
}

// ---------------------------------------------------------------------------------------------
// DATABASE — the rendering law, tested with no database in sight.
// ---------------------------------------------------------------------------------------------

describe("database connector — value rendering", () => {
  it("omits null and empty rather than writing the word 'null' into memory", () => {
    expect(renderDatabaseValue(null)).toBeUndefined();
    expect(renderDatabaseValue(undefined)).toBeUndefined();
    expect(renderDatabaseValue("   ")).toBeUndefined();
  });

  it("never decodes binary as text — the defect a PDF-as-UTF-8 makes famous", () => {
    const blob = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]);
    expect(renderDatabaseValue(blob)).toBe("<binary 6 bytes>");
    expect(renderDatabaseValue(blob)).not.toContain("PK");
  });

  it("keeps a 64-bit id exact instead of losing precision through Number", () => {
    expect(renderDatabaseValue(9007199254740993n)).toBe("9007199254740993");
  });

  it("renders a date as ISO 8601 and refuses an invalid one", () => {
    expect(renderDatabaseValue(new Date("2026-11-30T00:00:00.000Z"))).toBe("2026-11-30T00:00:00.000Z");
    expect(renderDatabaseValue(new Date("nonsense"))).toBeUndefined();
  });

  it("renders a JSON column on one line rather than as [object Object]", () => {
    expect(renderDatabaseValue({ tier: "gold", regions: ["eu"] })).toBe('{"tier":"gold","regions":["eu"]}');
  });
});

describe("database connector — a row is the unit and the header rides on it", () => {
  const rows = {
    columns: ["vendor_id", "vendor_name", "annual_value_usd", "terminated_at", "contract_pdf"],
    rows: [
      {
        vendor_id: "C-8821",
        vendor_name: "Kestrel Logistics",
        annual_value_usd: 64200,
        terminated_at: null,
        contract_pdf: new Uint8Array(1024)
      },
      {
        vendor_id: "C-8822",
        vendor_name: "Saltmarsh Holdings, Inc.",
        annual_value_usd: 128900,
        terminated_at: "2027-02-14",
        contract_pdf: null
      }
    ]
  };
  const spec = { name: "erp.vendors", sql: "SELECT * FROM vendors", keyColumns: ["vendor_id"] };

  it("co-locates every cell of one row and names each with its column", () => {
    const parse = parseDatabaseRows(rows, spec, "postgres");
    expect(parse.segments).toHaveLength(2);
    const first = parse.segments[0]?.text ?? "";
    expect(first).toContain("vendor_id: C-8821");
    expect(first).toContain("vendor_name: Kestrel Logistics");
    expect(first).toContain("annual_value_usd: 64200");
  });

  it("carries the source's OWN key on the unit, not just the ordinal", () => {
    const parse = parseDatabaseRows(rows, spec, "postgres");
    expect(parse.segments[0]?.unit.key).toBe("vendor_id=C-8821");
    expect(parse.segments[1]?.unit.key).toBe("vendor_id=C-8822");
    expect(parse.segments[0]?.unit.label).toContain("[vendor_id=C-8821]");
  });

  it("omits the null column and says how many it omitted", () => {
    const parse = parseDatabaseRows(rows, spec, "postgres");
    expect(parse.segments[0]?.text).not.toContain("terminated_at");
    expect(parse.warnings.join(" ")).toContain("omitted rather than rendered");
  });

  it("stores a BLOB as its size, so the row stays retrievable instead of becoming noise", () => {
    const parse = parseDatabaseRows(rows, spec, "postgres");
    expect(parse.segments[0]?.text).toContain("contract_pdf: <binary 1024 bytes>");
  });

  it("warns loudly when there is no key, because an ordinal citation does not survive a delete", () => {
    const parse = parseDatabaseRows(rows, { name: "erp.vendors", sql: "SELECT 1" }, "postgres");
    expect(parse.warnings.join(" ")).toContain("cites by ORDINAL only");
    expect(parse.segments[0]?.unit.key).toBeUndefined();
  });

  it("drops an excluded column entirely — a secret must not reach the store to be redacted later", () => {
    const parse = parseDatabaseRows(rows, { ...spec, excludeColumns: ["contract_pdf"] }, "postgres");
    expect(parse.segments.map((segment) => segment.text).join("\n")).not.toContain("contract_pdf");
  });

  it("splits a wide row into parts that EACH re-carry the key", () => {
    const wide = {
      columns: ["id", ...Array.from({ length: 40 }, (_, index) => `field_${index}`)],
      rows: [
        {
          id: "ROW-1",
          ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field_${index}`, `value-${index} `.repeat(6)]))
        }
      ]
    };
    const parse = parseDatabaseRows(wide, { name: "wide", sql: "SELECT *", keyColumns: ["id"], maxRowChars: 400 }, "sqlite");
    expect(parse.segments.length).toBeGreaterThan(1);
    for (const segment of parse.segments) {
      // The shear this whole lane exists to prevent, one level down: without the re-carried key,
      // part 2 is a run of values with nothing naming the entity they belong to.
      expect(segment.text).toContain("id: ROW-1");
      expect(segment.unit.key).toBe("id=ROW-1");
      expect(segment.unit.ordinal).toBe(1);
    }
  });

  it("refuses a result set that renders to nothing rather than writing an empty document", () => {
    expect(() => parseDatabaseRows({ rows: [{ a: null }] }, { name: "empty", sql: "SELECT" }, "sqlite")).toThrow(
      MemoryIngestError
    );
  });
});

// ---------------------------------------------------------------------------------------------
// DATABASE — against a REAL SQLite database, through the shipped adapter.
// ---------------------------------------------------------------------------------------------

function seedDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE owners(owner_id TEXT PRIMARY KEY, owner_name TEXT, region TEXT);
    CREATE TABLE vendors(
      vendor_id TEXT PRIMARY KEY, vendor_name TEXT, annual_value_usd INTEGER,
      renewal_date TEXT, owner_id TEXT, notes TEXT, contract_pdf BLOB, terminated_at TEXT
    );
  `);
  db.prepare("INSERT INTO owners VALUES(?,?,?)").run("O-1", "Priya Raghavan", "EMEA");
  db.prepare("INSERT INTO owners VALUES(?,?,?)").run("O-2", "Dana Whitfield", "AMER");
  const insert = db.prepare("INSERT INTO vendors VALUES(?,?,?,?,?,?,?,?)");
  insert.run("C-8821", "Kestrel Logistics", 64200, "2026-11-30", "O-1", "Freight and last-mile", null, null);
  insert.run("C-8822", "Saltmarsh Holdings, Inc.", 128900, "2027-02-14", "O-2", "Holding company, northern depots", null, null);
  insert.run("C-8823", "Ashgrove Facilities", 231000, "2028-03-22", "O-2", "Building services", Buffer.from(new Uint8Array(2048)), null);
  return db;
}

describe("database puller — a real SQLite database, end to end", () => {
  it("ingests rows under ONE binding, with provenance that names the system and the row", async () => {
    const db = seedDatabase();
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    const client = nodeSqliteClient(db, "erp.db");
    const receipt = await ingestMemoryFeed(
      databasePuller({
        client,
        queries: [
          {
            name: "erp.vendors",
            sql: `SELECT v.vendor_id, v.vendor_name, v.annual_value_usd, v.renewal_date,
                         o.owner_name, o.region, v.notes, v.contract_pdf
                  FROM vendors v JOIN owners o ON o.owner_id = v.owner_id
                  ORDER BY v.vendor_id`,
            keyColumns: ["vendor_id"]
          }
        ]
      }),
      { feedId: "erp-nightly", binding: binding("tenant-a"), actor: "test:live-sources" },
      { store }
    );

    expect(receipt.ok).toBe(true);
    expect(receipt.documentCount).toBe(1);
    expect(receipt.recordCount).toBe(3);

    const records = (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-a");
    const kestrel = records.find((record) => record.content.includes("Kestrel Logistics"));
    expect(kestrel).toBeDefined();
    // The JOIN is what makes this a fact at all: the vendor's name is in one table, the owner's in
    // another, and NO single row of either holds the association.
    expect(kestrel?.content).toContain("owner_name: Priya Raghavan");
    expect(kestrel?.content).toContain("annual_value_usd: 64200");

    const ingest = kestrel?.metadata?.ingest as Record<string, unknown>;
    expect(ingest.sourceUri).toBe("sqlite://erp.db/erp.vendors");
    expect(ingest.channel).toBe("connector:database");
    expect(ingest.actor).toBe("test:live-sources");
    expect((ingest.sourceUnit as Record<string, unknown>).key).toBe("vendor_id=C-8821");
    expect((ingest.sourceUnit as Record<string, unknown>).type).toBe("row");
    db.close();
  });

  it("keeps a BLOB out of memory as bytes, so the row is still recallable", async () => {
    const db = seedDatabase();
    const store = new InMemoryMemoryStore({ lexical: true });
    await ingestMemoryFeed(
      databasePuller({
        client: nodeSqliteClient(db, "erp.db"),
        queries: [{ name: "erp.vendors", sql: "SELECT * FROM vendors", keyColumns: ["vendor_id"] }]
      }),
      { feedId: "erp", binding: binding("tenant-a"), actor: "test" },
      { store }
    );
    const ashgrove = (await store.list("workspace")).find((record) => record.content.includes("Ashgrove"));
    expect(ashgrove?.content).toContain("contract_pdf: <binary 2048 bytes>");
    expect(ashgrove?.content).toContain("annual_value_usd: 231000");
    db.close();
  });

  it("REPLACES the previous sync rather than accumulating a second generation", async () => {
    const db = seedDatabase();
    const store = new InMemoryMemoryStore({ lexical: true });
    const feed = (): Promise<unknown> =>
      ingestMemoryFeed(
        databasePuller({
          client: nodeSqliteClient(db, "erp.db"),
          queries: [{ name: "erp.vendors", sql: "SELECT * FROM vendors ORDER BY vendor_id", keyColumns: ["vendor_id"] }]
        }),
        { feedId: "erp", binding: binding("tenant-a"), actor: "test" },
        { store }
      );
    await feed();
    const first = (await store.list("workspace")).length;
    await feed();
    const second = (await store.list("workspace")).length;
    // Accumulate-on-re-sync is how a memory store silently doubles every night.
    expect(second).toBe(first);
    db.close();
  });

  it("[NEGATIVE] never returns another tenant's rows from the same database", async () => {
    const db = seedDatabase();
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    for (const tenant of ["tenant-a", "tenant-b"]) {
      await ingestMemoryFeed(
        databasePuller({
          client: nodeSqliteClient(db, "erp.db"),
          queries: [{ name: "erp.vendors", sql: "SELECT * FROM vendors", keyColumns: ["vendor_id"] }]
        }),
        { feedId: `erp-${tenant}`, binding: binding(tenant), actor: "test" },
        { store }
      );
    }
    const foreign = new Set(
      (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-b").map((record) => record.id)
    );
    expect(foreign.size).toBeGreaterThan(0);
    const results = await store.search({
      text: "Kestrel Logistics annual value",
      scopes: ["workspace"],
      workspaceId: "tenant-a",
      retrieval: { mode: "hybrid" },
      limit: 100
    });
    expect(results.length).toBeGreaterThan(0);
    // A leak at rank 100 is still a leak, so the assertion is over the WHOLE ranking.
    expect(results.filter((result) => foreign.has(result.record.id))).toHaveLength(0);
    db.close();
  });

  it("[NEGATIVE] a second tenant syncing the SAME feed id does not delete the first's memory", async () => {
    // The write-side leak. `store.list(scope)` returns every tenant's records, so a documentId-only
    // replace predicate made tenant B's sync erase tenant A's rows — and a live feed derives its
    // document id from the SOURCE, so two customers pulling their own `erp.vendors` collide by
    // design. Reproduced against the compiled dist at 89abd826; this pins the fix.
    const db = seedDatabase();
    const store = new InMemoryMemoryStore({ lexical: true });
    const sync = (tenant: string): Promise<unknown> =>
      ingestMemoryFeed(
        databasePuller({
          client: nodeSqliteClient(db, "erp.db"),
          queries: [{ name: "erp.vendors", sql: "SELECT * FROM vendors", keyColumns: ["vendor_id"] }]
        }),
        { feedId: "erp-nightly", binding: binding(tenant), actor: "test" },
        { store }
      );
    await sync("tenant-a");
    const beforeCount = (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-a").length;
    expect(beforeCount).toBe(3);
    await sync("tenant-b");
    const afterCount = (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-a").length;
    expect(afterCount).toBe(beforeCount);
    db.close();
  });

  it("[NEGATIVE] the same destructive replace is impossible through the plain document door", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const document = (workspaceId: string, text: string) => ({
      id: "erp.vendors",
      text,
      binding: binding(workspaceId),
      provenance: { sourceUri: "postgres://erp/vendors", channel: "upload", actor: "test" }
    });
    await ingestMemoryDocument(document("tenant-a", "Kestrel Logistics is contracted at 64200 USD."), { store });
    await ingestMemoryDocument(document("tenant-b", "Halcyon Marine is contracted at 88750 USD."), { store });
    const a = (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-a");
    expect(a).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// CRAWL POLICY — identity, scope, permission.
// ---------------------------------------------------------------------------------------------

describe("crawl policy", () => {
  it("gives two tracking-decorated URLs the same identity", () => {
    const a = normalizeCrawlUrl("https://Acme.example/policy?utm_source=news&b=2&a=1#section-3");
    const b = normalizeCrawlUrl("https://acme.example/policy?a=1&b=2");
    expect(a).toBe(b);
  });

  it("refuses anything that is not absolute http(s)", () => {
    expect(normalizeCrawlUrl("mailto:sales@acme.example")).toBeUndefined();
    expect(normalizeCrawlUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeCrawlUrl("/relative")).toBeUndefined();
  });

  it("reads links from the RAW html, including the nav the sanitizer will delete", () => {
    const links = extractCrawlLinks(
      '<nav><a href="/a">A</a><a href="/a">dup</a></nav><p><a href="https://other.example/x">x</a></p>',
      "https://acme.example/index"
    );
    expect(links).toEqual(["https://acme.example/a", "https://other.example/x"]);
  });

  it("honours the most specific robots group and lets the longest rule win", () => {
    const policy = parseRobots(
      ["User-agent: *", "Disallow: /", "", "User-agent: omega-memory-crawler", "Disallow: /internal", "Allow: /internal/public"].join(
        "\n"
      ),
      "omega-memory-crawler"
    );
    expect(policy.matchedAgent).toBe("omega-memory-crawler");
    expect(robotsAllows(policy, "https://acme.example/policy")).toBe(true);
    expect(robotsAllows(policy, "https://acme.example/internal/secret")).toBe(false);
    expect(robotsAllows(policy, "https://acme.example/internal/public/notes")).toBe(true);
  });

  it("treats a site that said nothing as a site that did not say no", () => {
    expect(robotsAllows(parseRobots("", "omega"), "https://acme.example/x")).toBe(true);
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow:", "omega"), "https://acme.example/x")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// CROSS-PAGE BOILERPLATE.
// ---------------------------------------------------------------------------------------------

describe("cross-page boilerplate", () => {
  const page = (url: string, texts: readonly string[]) => ({
    url,
    segments: texts.map((text, index) => ({ text, unit: { type: "section" as const, ordinal: index + 1 } }))
  });
  const support = "Need help? Contact our support team at support@acme.example and we will respond.";

  it("finds the block that repeats and leaves the blocks that differ", () => {
    const verdict = detectBoilerplate([
      page("/1", [support, "Refunds above 25,000 USD require the controller."]),
      page("/2", [support, "Settlement completes within fourteen calendar days."]),
      page("/3", [support, "Escalate any refund above 2,000 USD to the duty manager."]),
      page("/4", [support, "The European Union settles in ten days."])
    ]);
    expect(verdict.templateKeys.size).toBe(1);
    expect(verdict.evidence[0]?.pages).toBe(4);
    expect(verdict.evidence[0]?.sample).toContain("Need help?");
  });

  it("does not mark anything as template on a crawl too small to tell", () => {
    const verdict = detectBoilerplate([page("/1", [support]), page("/2", [support])]);
    expect(verdict.templateKeys.size).toBe(0);
  });

  it("keeps two sentences that differ only in a number — those are two FACTS", () => {
    const verdict = detectBoilerplate([
      page("/1", ["Settlement completes within fourteen days."]),
      page("/2", ["Settlement completes within ten days."]),
      page("/3", ["Settlement completes within twenty-one days."])
    ]);
    expect(verdict.templateKeys.size).toBe(0);
  });

  it("reports a page that is ALL template rather than silently emptying it", () => {
    const verdict = detectBoilerplate([
      page("/1", [support, "Unique one."]),
      page("/2", [support, "Unique two."]),
      page("/3", [support]),
      page("/4", [support, "Unique four."])
    ]);
    expect(verdict.fullyBoilerplatePages).toEqual(["/3"]);
  });
});

// ---------------------------------------------------------------------------------------------
// CRAWLER — over a deterministic in-process site.
// ---------------------------------------------------------------------------------------------

const SUPPORT_CARD =
  "<p>Need help? Contact our support team at support@acme.example and we will respond within one business day.</p>";

function sitePage(title: string, body: string): string {
  return `<!DOCTYPE html><html><head><title>${title} — Acme Corp</title></head><body>
<a class="skip-link" href="#content">Skip to main content</a>
<header class="site-header"><nav role="navigation"><ul>
  <li><a href="/policy">Policy</a></li><li><a href="/timelines">Timelines</a></li>
  <li><a href="/regions">Regions</a></li><li><a href="/internal/secret">Internal</a></li>
  <li><a href="https://partner.example/promo">Partner</a></li><li>Careers</li>
</ul></nav></header>
<div class="cookie-consent"><p>We use cookies to improve your experience.</p><button>Accept all cookies</button></div>
<div id="content"><h1>${title}</h1>${body}${SUPPORT_CARD}</div>
<footer class="site-footer"><p>Follow us on social media. All rights reserved.</p></footer>
</body></html>`;
}

const SITE: Readonly<Record<string, string>> = {
  "/": sitePage("Refunds and escalation", "<p>This policy governs every customer refund issued by Acme Corp.</p>"),
  "/policy": sitePage(
    "Escalation thresholds",
    "<p>A refund above 25,000 USD requires written approval from the controller before release.</p>"
  ),
  "/timelines": sitePage(
    "Timelines",
    "<p>Settlement completes within fourteen calendar days of acknowledgement, excluding public holidays.</p>"
  ),
  "/regions": sitePage(
    "Regional exceptions",
    "<table><tr><th>region</th><th>settlement_days</th><th>approver</th></tr>" +
      "<tr><td>European Union</td><td>10</td><td>regional controller</td></tr></table>" +
      '<p>Deeper detail lives in the <a href="/regions/apac">APAC note</a>.</p>'
  ),
  "/regions/apac": sitePage("APAC", "<p>Asia Pacific settles in twenty-one days, approved by the duty manager.</p>"),
  "/internal/secret": sitePage("Internal", "<p>The internal escalation codeword is HALCYON-DELTA.</p>")
};

const ROBOTS = ["User-agent: *", "Disallow: /internal", ""].join("\n");

/** A deterministic transport over the fixture site. Records every URL it was asked for. */
function fakeFetch(calls: string[]): MemoryCrawlFetch {
  return async (url: string): Promise<MemoryCrawlResponse> => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.host !== "acme.example") {
      return { url, status: 200, contentType: "text/html", body: sitePage("Partner promo", "<p>Buy our thing.</p>") };
    }
    if (parsed.pathname === "/robots.txt") {
      return { url, status: 200, contentType: "text/plain", body: ROBOTS };
    }
    if (parsed.pathname === "/brochure.pdf") {
      return { url, status: 200, contentType: "application/pdf", body: "%PDF-1.4 binary" };
    }
    const body = SITE[parsed.pathname];
    if (body === undefined) {
      return { url, status: 404, contentType: "text/html", body: "not found" };
    }
    return { url, status: 200, contentType: "text/html", body, lastModified: "2026-07-01T00:00:00.000Z" };
  };
}

const noSleep = async (): Promise<void> => undefined;

describe("crawler — scope, permission and identity", () => {
  it("stays on the seed host and never follows an off-site link", async () => {
    const calls: string[] = [];
    const { pages, log } = await crawlSite({
      seeds: ["https://acme.example/"],
      fetch: fakeFetch(calls),
      sleep: noSleep
    });
    expect(pages.every((page) => page.url.startsWith("https://acme.example/"))).toBe(true);
    expect(calls.some((url) => url.includes("partner.example"))).toBe(false);
    expect(log.skipped.some((skip) => skip.reason.includes("outside the declared crawl scope"))).toBe(true);
  });

  it("[NEGATIVE] never fetches a path robots.txt disallows", async () => {
    const calls: string[] = [];
    const { pages, log } = await crawlSite({
      seeds: ["https://acme.example/"],
      fetch: fakeFetch(calls),
      sleep: noSleep
    });
    expect(calls).not.toContain("https://acme.example/internal/secret");
    expect(pages.some((page) => page.html.includes("HALCYON-DELTA"))).toBe(false);
    expect(log.skipped.some((skip) => skip.reason.includes("robots.txt disallows"))).toBe(true);
  });

  it("fetches robots.txt BEFORE the first content page", async () => {
    const calls: string[] = [];
    await crawlSite({ seeds: ["https://acme.example/"], fetch: fakeFetch(calls), sleep: noSleep });
    expect(calls[0]).toBe("https://acme.example/robots.txt");
  });

  it("refuses a non-HTML response instead of parsing its bytes as markup", async () => {
    const calls: string[] = [];
    const { log } = await crawlSite({
      seeds: ["https://acme.example/brochure.pdf"],
      fetch: fakeFetch(calls),
      sleep: noSleep
    });
    expect(log.skipped.some((skip) => skip.reason.includes("is not HTML"))).toBe(true);
  });

  it("stores a page once even when two URLs serve it", async () => {
    const calls: string[] = [];
    const { pages } = await crawlSite({
      seeds: ["https://acme.example/policy", "https://acme.example/policy?utm_source=email"],
      fetch: fakeFetch(calls),
      sleep: noSleep,
      maxDepth: 0
    });
    expect(pages).toHaveLength(1);
  });

  it("honours the depth cap", async () => {
    const calls: string[] = [];
    const shallow = await crawlSite({ seeds: ["https://acme.example/"], fetch: fakeFetch(calls), sleep: noSleep, maxDepth: 0 });
    expect(shallow.pages).toHaveLength(1);
    const deep = await crawlSite({ seeds: ["https://acme.example/"], fetch: fakeFetch([]), sleep: noSleep, maxDepth: 2 });
    expect(deep.pages.map((page) => page.url)).toContain("https://acme.example/regions/apac");
  });

  it("stops at the page cap and SAYS it stopped", async () => {
    const { pages, log } = await crawlSite({
      seeds: ["https://acme.example/"],
      fetch: fakeFetch([]),
      sleep: noSleep,
      maxPages: 2
    });
    expect(pages).toHaveLength(2);
    expect(log.warnings.join(" ")).toContain("page cap");
  });
});

describe("crawler — what becomes memory", () => {
  async function crawlIntoStore(workspaceId: string, store: InMemoryMemoryStore): Promise<MemorySourcePuller> {
    const puller = crawlPuller({ seeds: ["https://acme.example/"], fetch: fakeFetch([]), sleep: noSleep, maxDepth: 2 });
    await ingestMemoryFeed(
      puller,
      { feedId: "acme-site", binding: binding(workspaceId), actor: "test:crawl" },
      { store }
    );
    return puller;
  }

  it("keeps the content and drops the navigation, the cookie banner and the footer", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await crawlIntoStore("tenant-a", store);
    const all = (await store.list("workspace")).map((record) => record.content).join("\n");
    expect(all).toContain("fourteen calendar days");
    expect(all).toContain("regional controller");
    expect(all).not.toContain("Accept all cookies");
    expect(all).not.toContain("Skip to main content");
    expect(all).not.toContain("All rights reserved");
  });

  it("drops the in-content support card that NO single page could identify as template", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    await crawlIntoStore("tenant-a", store);
    const all = (await store.list("workspace")).map((record) => record.content).join("\n");
    // It sits inside #content, in a plain <p>, with no class, role or element name that says what
    // it is. The single-page filter cannot see it; repetition across the crawl can.
    expect(all).not.toContain("Need help? Contact our support team");
  });

  it("cites the page URL, and re-crawling replaces rather than duplicates", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    await crawlIntoStore("tenant-a", store);
    const first = (await store.list("workspace")).length;
    const record = (await store.list("workspace")).find((item) => item.content.includes("fourteen calendar days"));
    const ingest = record?.metadata?.ingest as Record<string, unknown>;
    expect(ingest.sourceUri).toBe("https://acme.example/timelines");
    expect(ingest.channel).toBe("connector:html");
    expect((ingest.sourceUnit as Record<string, unknown>).type).toBe("section");

    await crawlIntoStore("tenant-a", store);
    expect((await store.list("workspace")).length).toBe(first);
  });

  it("publishes what it removed, so the filter can be audited without re-crawling", async () => {
    const puller = crawlPuller({ seeds: ["https://acme.example/"], fetch: fakeFetch([]), sleep: noSleep, maxDepth: 2 });
    const store = new InMemoryMemoryStore({});
    await ingestMemoryFeed(puller, { feedId: "acme", binding: binding("t"), actor: "test" }, { store });
    const log = (puller as ReturnType<typeof crawlPuller>).log();
    expect(log?.boilerplate?.evidence.some((item) => item.sample.includes("Need help?"))).toBe(true);
    expect(log?.robotsAgent).toBe("*");
  });

  it("[NEGATIVE] never returns another tenant's copy of the same site", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await crawlIntoStore("tenant-a", store);
    await crawlIntoStore("tenant-b", store);
    const foreign = new Set(
      (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-b").map((record) => record.id)
    );
    expect(foreign.size).toBeGreaterThan(0);
    for (const query of ["how long does settlement take", "who approves a refund above 25,000 USD"]) {
      const results = await store.search({
        text: query,
        scopes: ["workspace"],
        workspaceId: "tenant-a",
        retrieval: { mode: "hybrid" },
        limit: 200
      });
      expect(results.filter((result) => foreign.has(result.record.id))).toHaveLength(0);
    }
  });

  it("[NEGATIVE] a second tenant crawling the same site does not delete the first's memory", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const crawl = async (tenant: string): Promise<void> => {
      await ingestMemoryFeed(
        crawlPuller({ seeds: ["https://acme.example/"], fetch: fakeFetch([]), sleep: noSleep, maxDepth: 2 }),
        // The SAME feed id on purpose: two customers pointing a connector at the same public site is
        // ordinary, and it must not make one of them erase the other.
        { feedId: "acme-site", binding: binding(tenant), actor: "test" },
        { store }
      );
    };
    await crawl("tenant-a");
    const before = (await store.list("workspace")).filter((record) => record.workspaceId === "tenant-a").length;
    expect(before).toBeGreaterThan(0);
    await crawl("tenant-b");
    expect((await store.list("workspace")).filter((record) => record.workspaceId === "tenant-a").length).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------
// THE FEED SEAM — the governance that both connectors inherit.
// ---------------------------------------------------------------------------------------------

describe("feed governance", () => {
  const neverCalled: MemoryCrawlFetch = async () => {
    throw new Error("the transport was reached despite an invalid binding");
  };

  it("validates the binding BEFORE a single request leaves the process", async () => {
    const store = new InMemoryMemoryStore({});
    await expect(
      ingestMemoryFeed(
        crawlPuller({ seeds: ["https://acme.example/"], fetch: neverCalled, sleep: noSleep }),
        // workspace-scoped with no workspaceId: the binding a caller gets wrong most often.
        { feedId: "acme", binding: { scope: "workspace" }, actor: "test" },
        { store }
      )
    ).rejects.toThrow(MemoryIngestError);
  });

  it("refuses an unattributed sync", async () => {
    const store = new InMemoryMemoryStore({});
    await expect(
      ingestMemoryFeed(
        crawlPuller({ seeds: ["https://acme.example/"], fetch: neverCalled, sleep: noSleep }),
        { feedId: "acme", binding: binding("t"), actor: "  " },
        { store }
      )
    ).rejects.toThrow(/actor/);
  });

  it("namespaces document ids so a remote-supplied key cannot forge another feed's document", () => {
    // Without the reserved separator, a row named `other-feed::erp.vendors` in feed `x` would
    // produce the id `x::other-feed::erp.vendors`; the sanitizer collapses the injected separator so
    // the forged id cannot be constructed.
    expect(feedDocumentId("x", "other::vendors")).toBe("x::other_vendors");
    expect(feedDocumentId("x", "vendors")).toBe("x::vendors");
    expect(feedDocumentId("x", "a\nb")).toBe("x::ab");
    expect(() => feedDocumentId("x", "  ")).toThrow(MemoryIngestError);
  });

  it("isolates one document's failure and counts it instead of losing the feed", async () => {
    const store = new InMemoryMemoryStore({});
    const puller: MemorySourcePuller = {
      id: "mixed",
      sourceKind: "test",
      async *pull() {
        yield { key: "good", source: { uri: "file:///a.csv", text: "a,b\n1,2", mediaType: "text/csv" } };
        yield { key: "bad", source: { uri: "file:///b.zip", text: "PK", mediaType: "application/zip" } };
        yield { key: "good2", source: { uri: "file:///c.csv", text: "a,b\n3,4", mediaType: "text/csv" } };
      }
    };
    const receipt = await ingestMemoryFeed(puller, { feedId: "mix", binding: binding("t"), actor: "test" }, { store });
    expect(receipt.ok).toBe(false);
    expect(receipt.failureCount).toBe(1);
    expect(receipt.documentCount).toBe(2);
    expect(receipt.documents.find((document) => document.key === "bad")?.error).toContain("No connector");
  });

  it("stops at the document cap and reports the sync as incomplete", async () => {
    const store = new InMemoryMemoryStore({});
    const puller: MemorySourcePuller = {
      id: "many",
      sourceKind: "test",
      async *pull() {
        for (let index = 0; index < 10; index += 1) {
          yield { key: `row-${index}`, source: { uri: `file:///${index}.csv`, text: "a,b\n1,2", mediaType: "text/csv" } };
        }
      }
    };
    const receipt = await ingestMemoryFeed(
      puller,
      { feedId: "many", binding: binding("t"), actor: "test", maxDocuments: 3 },
      { store }
    );
    expect(receipt.documentCount).toBe(3);
    expect(receipt.ok).toBe(false);
    expect(receipt.warnings.join(" ")).toContain("3-document cap");
  });
});

// ---------------------------------------------------------------------------------------------
// THE SHIPPED TRANSPORT, against a REAL HTTP server.
// ---------------------------------------------------------------------------------------------

describe("httpCrawlFetch — the transport the product uses", () => {
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = (request.url ?? "/").split("?")[0] ?? "/";
      if (path === "/robots.txt") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(ROBOTS);
        return;
      }
      if (path === "/moved") {
        response.writeHead(302, { location: "/policy" });
        response.end();
        return;
      }
      const body = SITE[path === "/index.html" ? "/" : path];
      if (body === undefined) {
        response.writeHead(404, { "content-type": "text/html" });
        response.end("not found");
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "last-modified": "Wed, 01 Jul 2026 00:00:00 GMT" });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("crawls a real server over a real socket and stores only the content", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    const puller = crawlPuller({
      seeds: [`${origin}/`],
      fetch: httpCrawlFetch({ userAgent: "omega-memory-crawler" }),
      delayMs: 0,
      maxDepth: 2
    });
    const receipt = await ingestMemoryFeed(
      puller,
      { feedId: "live", binding: binding("tenant-a"), actor: "test:http" },
      { store }
    );
    expect(receipt.documentCount).toBeGreaterThanOrEqual(4);
    const all = (await store.list("workspace")).map((record) => record.content).join("\n");
    expect(all).toContain("fourteen calendar days");
    expect(all).not.toContain("Accept all cookies");
    expect(all).not.toContain("Need help? Contact our support team");
    // robots.txt served over the same socket, honoured over the same socket.
    expect(all).not.toContain("HALCYON-DELTA");
    const log = puller.log();
    expect(log?.fetched).toBeGreaterThan(0);
    expect(log?.skipped.some((skip) => skip.reason.includes("robots.txt disallows"))).toBe(true);
  });

  it("follows a redirect and cites the URL that answered", async () => {
    const response = await httpCrawlFetch({})(`${origin}/moved`);
    expect(response.status).toBe(200);
    expect(response.url).toBe(`${origin}/policy`);
    expect(response.lastModified).toBe("2026-07-01T00:00:00.000Z");
  });
});
