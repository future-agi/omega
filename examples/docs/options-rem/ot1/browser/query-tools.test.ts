// The read tools' inputs, each against a real Chromium and the fixture site on loopback:
// browser_dom_query, browser_links, browser_console_messages, browser_network_requests, browser_read_record
// and browser_table_aggregate.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { main as domQuery } from "./dom-query.ts";
import { SALES_PAGES } from "./fixture-site.ts";
import { main as links } from "./links.ts";
import { main as pageLogs } from "./page-logs.ts";
import { main as readRecord } from "./read-record.ts";
import { EXAMPLES, main as run } from "./run.ts";
import { main as tableAggregate } from "./table-aggregate.ts";

async function printed(name: string, t: TestContext): Promise<string[]> {
  const log = t.mock.method(console, "log", () => {});
  await run(name);
  return log.mock.calls.map((call) => String(call.arguments[0]));
}

test("the page's commands run the code the page shows", () => {
  assert.equal(EXAMPLES["dom-query"], domQuery);
  assert.equal(EXAMPLES.links, links);
  assert.equal(EXAMPLES["page-logs"], pageLogs);
  assert.equal(EXAMPLES["read-record"], readRecord);
  assert.equal(EXAMPLES["table-aggregate"], tableAggregate);
});

test("browser_dom_query projects visible cards, filters them, caps the rows and strips query strings", async (t) => {
  assert.deepEqual(await printed("dom-query", t), [
    "cards: 5 match the selector, 4 visible",
    "team Engines: 2 matched, 1 returned, complete false",
    'row: {"name":["Ada Lovelace"],"profile":["http://127.0.0.1:<port>/people/1"],"team":["Engines"],"id":["person-1"]}',
    "warning: 2 row(s) matched, but maxRows=1 permits at most 1.",
    'equalsAny ["engines"]: 0 rows',
    'containsAny ["engine", "compiler"], caseSensitive false: 3 rows'
  ]);
});

test("browser_links lists hidden menu links, filters by term, and caps the list", async (t) => {
  assert.deepEqual(await printed("links", t), [
    "all: 9 of 9 anchors, truncated false",
    "  People /people",
    "  Teams /teams",
    "  Ada Lovelace /people/1",
    "  Grace Hopper /people/2",
    "  Alan Turing /people/3",
    "  Edsger Dijkstra /people/4",
    "  Billing /admin/billing (hidden)",
    "  Audit log /admin/audit (hidden)",
    "  Former Employee /people/9 (hidden)",
    'containsAny ["admin"]: Billing /admin/billing (hidden), Audit log /admin/audit (hidden)',
    'containsAny ["admin"], includeHidden false: 0 links',
    "maxLinks 2: People /people, Teams /teams; truncated true"
  ]);
});

test("the console and network tools list a page's messages and requests, and mark a refused request", async (t) => {
  assert.deepEqual(await printed("page-logs", t), [
    "console 1 log: diagnose loaded",
    "console 2 warning: session token=[REDACTED] expires soon",
    "console 3 error: stock is unavailable",
    "returned 3, truncated true, dropped 0",
    "level error: 3 stock is unavailable",
    "sinceSequence 2: 3",
    "GET http://127.0.0.1:<port>/api/items 200, 21 bytes",
    "GET http://127.0.0.1:<port> refused",
    "GET http://127.0.0.1:<port>/gone 404, 107 bytes",
    "failedOnly: http://127.0.0.1:<port>"
  ]);
});

test("browser_read_record reads labelled values, never form values, waits with waitMs, and goes back", async (t) => {
  assert.deepEqual(await printed("read-record", t), [
    'selector: read /people/1: {"Email":"ada@example.com","Employee ID":"E-1001","Status":"Active","Phone":null}',
    "  returned to the list: true, now on /people",
    'href /people/2: {"email:":"grace@example.com"}',
    'href /people/3: {"Status":null}; waitMs 2000: {"Status":"On leave"}',
    "selector and href: browser_read_record requires exactly one of selector or href to open the record detail page."
  ]);
});

test("browser_table_aggregate sums every page from the first, or one page, caps pages, filters rows and picks a table", async (t) => {
  const sum = (region: string, pages = SALES_PAGES) =>
    pages.flat().filter(([name]) => name === region).reduce((total, [, , amount]) => total + Number(amount), 0);
  assert.equal(sum("South"), 490, "the fixture's South total, all three pages");
  assert.equal(sum("North", SALES_PAGES.slice(0, 2)), 350, "North over the first two pages");
  assert.deepEqual(await printed("table-aggregate", t), [
    "sum Amount by Region: South 490, North 420, East 415 (3 pages, complete true)",
    "current_page, by column index: South 90, North 70, East 40 (1 pages, complete false)",
    "maxPages 2: South 400, East 375, North 350 (2 pages, complete false)",
    "  warning: Pagination stopped at the configured 2-page safety ceiling.",
    "count, rowQuery Region east: East 3 (3 pages, complete true)",
    '  rows: [["Di","75"],["Gus","300"]], 3 matched, 2 returned, truncated true',
    "tableIndex 1: Region, Target: South 500, East 450, North 400",
    "groupByColumn only: browser_table_aggregate operation=sum requires valueColumn."
  ]);
});
