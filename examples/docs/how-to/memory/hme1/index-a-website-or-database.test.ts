// The how-to's outcome: the crawl keeps three pages under robots.txt and the host scope, removes the
// line every page repeats, the SQL sync stores one record per row keyed by supplier_id, and both are
// cited back to their source. A re-sync replaces what it pulls and removes nothing it did not pull.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chunkMemoryDocument,
  chunkProseDocument,
  crawlPuller,
  httpCrawlFetch,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  type MemoryCrawlFetch
} from "@omega/memory";
import { main as check } from "./index-a-website-or-database-check.ts";
import { erpDatabase, syncDatabase, syncWebsite } from "./index-a-website-or-database.ts";
import { startSite } from "./site-server.ts";

test("the page's output: what the crawl kept and skipped, the sync, and two citations", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const store = await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "website: 3 pages, 3 records",
    '  skipped /internal/roadmap.html: robots.txt disallows it for "*"',
    "  skipped /catalog.pdf: content type application/pdf is not HTML",
    "  skipped https://social.example/acme: outside the declared crawl scope",
    "  removed from 3 pages: Questions about an order? Call the sales desk on 800 555 0100, weekdays 9 to 5.",
    "database: 1 query, 2 records",
    "Unopened paper can be returned within 30 days for a full refund. <- /returns.html",
    "supplier_id: S-100; supplier: Tejo Pulp; owner: Dana Reyes; renews_on: 2027-03-31" +
      " <- sqlite://erp/erp.supplier_contracts, row supplier_id=S-100"
  ]);
  const records = await store.list();
  assert.equal(records.length, 5);
  assert.ok(records.every((record) => record.scope === "org" && record.orgId === "acme"));
  assert.equal(records.some((record) => record.content.includes("800 555 0100")), false);
  assert.equal(records.some((record) => record.content.includes("price rise")), false);
});

test("a re-sync replaces what it pulls, and keeps a page it no longer finds", async () => {
  const site = await startSite();
  try {
    const store = new InMemoryMemoryStore();
    await syncWebsite(store, site.url);
    await syncWebsite(store, site.url);
    assert.equal((await store.list()).length, 3, "the same pages again: no second copy");

    const real = httpCrawlFetch();
    const withoutPricing: MemoryCrawlFetch = async (url) =>
      url.endsWith("/pricing.html") ? { url, status: 404, body: "" } : real(url);
    const puller = crawlPuller({ seeds: [site.url], fetch: withoutPricing, delayMs: 0 });
    await ingestMemoryFeed(puller, { feedId: "acme-site", binding: { scope: "org", orgId: "acme" }, actor: "t" }, { store });
    const pricing = (await store.list()).filter((record) => record.content.includes("6.40 EUR"));
    assert.equal(pricing.length, 1, "a page gone from the site stays in memory");
  } finally {
    await site.close();
  }
});

test("a database re-sync replaces the query's rows", async () => {
  const store = new InMemoryMemoryStore();
  const db = erpDatabase();
  await syncDatabase(store, db);
  db.exec("update contracts set owner = 'Ana Silva' where supplier_id = 'S-100'");
  await syncDatabase(store, db);
  const rows = (await store.list()).map((record) => record.content);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.includes("owner: Ana Silva")));
  assert.equal(rows.some((row) => row.includes("Dana Reyes")), false);

  db.exec("delete from contracts where supplier_id = 'S-200'");
  await syncDatabase(store, db);
  const left = (await store.list()).map((record) => record.content);
  assert.equal(left.length, 1, "the query is one document, so a deleted row leaves with the re-sync");
  assert.equal(left.some((row) => row.includes("Ebro Fibres")), false);
});

test("chunkMemoryDocument picks the chunker by format; chunkProseDocument keeps the text as prose", () => {
  const doc = {
    id: "suppliers.csv",
    fileName: "suppliers.csv",
    text: "supplier,owner\nTejo Pulp,Dana Reyes\nEbro Fibres,Eli Moreau\n",
    binding: { scope: "org" as const, orgId: "acme" },
    provenance: { sourceUri: "file:///suppliers.csv", channel: "upload", actor: "ops" }
  };
  const [byFormat] = chunkMemoryDocument(doc);
  assert.equal(byFormat!.format, "csv");
  assert.match(byFormat!.text, /supplier: Tejo Pulp \| owner: Dana Reyes/);
  const [asProse] = chunkProseDocument(doc);
  assert.equal(asProse!.format, "prose");
  assert.equal(asProse!.text.startsWith("supplier,owner"), true);
});

test("a binding without its tenant id is refused before the first request", async () => {
  let requests = 0;
  const fetch: MemoryCrawlFetch = async (url) => {
    requests += 1;
    return { url, status: 404, body: "" };
  };
  const puller = crawlPuller({ seeds: ["http://127.0.0.1:9/"], fetch, delayMs: 0 });
  await assert.rejects(
    ingestMemoryFeed(puller, { feedId: "acme-site", binding: { scope: "org" }, actor: "t" }, { store: new InMemoryMemoryStore() }),
    /carries no orgId/
  );
  assert.equal(requests, 0);
});
