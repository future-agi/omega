/**
 * Cookbook 27: website and database knowledge. Crawl a website and sync a database table into
 * governed memory, then let an agent answer from both with citations back to the page or the row.
 *
 * The crawler honours robots.txt, stays on the seed's host, refuses non-HTML links and removes text
 * that repeats across pages (the site template). The database sync runs arbitrary SQL, so the join
 * happens in the database, and every row keeps its key for citation. Both land under one tenancy
 * binding that the caller supplies, never the source. The agent only recalls; it writes nothing.
 *
 * Keyless by default: the "website" is a fake transport serving pages from memory, the database is
 * an in-memory node:sqlite database, and a scripted model plays the LLM. With OMEGA_LIVE_VERTEX=1 the
 * answer comes from Gemini on Vertex AI (one model call). The crawl and the database stay local.
 *
 *     node examples/cookbook/27-website-and-database-knowledge/index.mjs
 */
import { DatabaseSync } from "node:sqlite";
import { runAgent } from "@omega/core";
import { InMemoryMemoryStore, crawlPuller, crawlSite, databasePuller, ingestMemoryFeed, nodeSqliteClient } from "@omega/memory";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

/** Every record this recipe writes belongs to one tenant: the org "acme". */
export const ACME = { scope: "org", orgId: "acme" };

// 1. The website. A fake transport serves a small site from memory. Every page repeats one support
//    line inside <main>, which the per-page parser keeps, so only the cross-page check can spot it.
//    robots.txt closes /internal/, the nav links off-site and to a PDF. A real crawl passes
//    `fetch: httpCrawlFetch()` instead and leaves `sleep` out, so the politeness delay really waits.
const SUPPORT_LINE = "<p>Questions about an order? Our sales desk answers on 800 555 0100, weekdays 9 to 5.</p>";
const page = (title, body) =>
  `<!doctype html><html><head><title>${title}</title></head><body>` +
  '<nav><a href="/">Home</a> <a href="/pricing">Pricing</a> <a href="/returns">Returns</a> ' +
  '<a href="/internal/roadmap">Roadmap</a> <a href="https://social.example/acme">Follow us</a> <a href="/catalog.pdf">Catalog</a></nav>' +
  `<main><h1>${title}</h1>${body}${SUPPORT_LINE}</main><footer><p>Acme Paper Co., Lisbon</p></footer></body></html>`;

export const SITE_PAGES = {
  "https://acme.test/robots.txt": { contentType: "text/plain", body: "User-agent: *\nDisallow: /internal/\n" },
  "https://acme.test/": { body: page("Acme Paper", "<p>Acme Paper sells recycled office paper to businesses in Portugal and Spain.</p>") },
  "https://acme.test/pricing": { body: page("Pricing", "<p>A ream of recycled A4 paper costs 6.40 EUR. Orders over 200 EUR ship free.</p>") },
  "https://acme.test/returns": { body: page("Returns", "<p>Unopened paper can be returned within 30 days for a full refund.</p>") },
  "https://acme.test/internal/roadmap": { body: page("Roadmap", "<p>Price rise planned for Q3.</p>") },
  "https://acme.test/catalog.pdf": { contentType: "application/pdf", body: "%PDF-1.4" }
};

export function createFakeSite(pages = SITE_PAGES) {
  const fetched = [];
  const slept = [];
  return {
    fetched,
    slept,
    fetch: async (url) => {
      fetched.push(url);
      const hit = pages[url];
      return hit === undefined
        ? { url, status: 404, body: "" }
        : { url, status: 200, contentType: hit.contentType ?? "text/html; charset=utf-8", body: hit.body };
    },
    sleep: async (ms) => {
      slept.push(ms);
    }
  };
}

// 2. Crawl the site into memory. `crawlSite` alone is a dry run: it fetches and decides, but writes
//    nothing. `crawlPuller` + `ingestMemoryFeed` do the real sync. The binding and the actor come from
//    you, never from the site, and every page lands as document `<feedId>::<page url>`.
export async function previewCrawl(site = createFakeSite()) {
  return crawlSite({ seeds: ["https://acme.test/"], fetch: site.fetch, sleep: site.sleep });
}

export async function syncWebsite(store, { site = createFakeSite(), binding = ACME } = {}) {
  const puller = crawlPuller({ seeds: ["https://acme.test/"], fetch: site.fetch, sleep: site.sleep });
  const receipt = await ingestMemoryFeed(puller, { feedId: "acme-site", binding, actor: "nightly-crawler" }, { store });
  return { receipt, log: puller.log() };
}

// 3. The database. Supplier names and contract owners live in two tables; the SQL joins them, so one
//    row is one complete fact. `keyColumns` makes each row citable by its key, not its position.
export function createErpDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    create table suppliers (id text primary key, name text, country text);
    create table contracts (supplier_id text, owner text, renews_on text, annual_eur integer);
    insert into suppliers values ('S-100', 'Tejo Pulp', 'Portugal'), ('S-200', 'Ebro Fibres', 'Spain');
    insert into contracts values ('S-100', 'Dana Reyes', '2027-03-31', 84000), ('S-200', 'Eli Moreau', '2026-11-30', 51000);
  `);
  return db;
}

export const SUPPLIER_CONTRACTS = {
  name: "erp.supplier_contracts",
  sql: `select s.id as supplier_id, s.name as supplier, s.country, c.owner, c.renews_on, c.annual_eur
        from suppliers s join contracts c on c.supplier_id = s.id order by s.id`,
  keyColumns: ["supplier_id"]
};

export async function syncDatabase(store, db, { queries = [SUPPLIER_CONTRACTS] } = {}) {
  const puller = databasePuller({ client: nodeSqliteClient(db, "erp"), queries });
  return ingestMemoryFeed(puller, { feedId: "erp", binding: ACME, actor: "erp-sync" }, { store });
}

// 4. The agent. Its memory policy recalls org-scoped records and writes nothing back. The runtime
//    searches with the run's orgId, so another org's run recalls none of this. The scripted model
//    answers only from the memory context it was shown, citing each fact's [mem:<id>] tag.
export const MEMORY_POLICY = { enabled: true, scopes: ["org"], topK: 4 };

function recalledEntries(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  return system
    .split(/\n(?=- \[mem:)/)
    .filter((chunk) => chunk.startsWith("- [mem:"))
    .map((chunk) => ({ citation: chunk.match(/^- \[(mem:[^\]]+)\]/)[1], text: chunk }));
}

function answerFromMemory(request) {
  const entries = recalledEntries(request);
  const contract = entries.find((entry) => entry.text.includes("supplier: Tejo Pulp"));
  const returns = entries.find((entry) => /returned within/.test(entry.text));
  if (contract === undefined || returns === undefined) return { content: "I could not find that in the company knowledge." };
  const owner = contract.text.match(/(?:^|\\n)owner: ([^\\"\n]+)/m)[1];
  const renews = contract.text.match(/(?:^|\\n)renews_on: ([^\\"\n]+)/m)[1];
  const policy = returns.text.match(/(Unopened paper[^.]*)\./)[1];
  return { content: `${owner} owns the Tejo Pulp contract, which renews on ${renews} [${contract.citation}]. ${policy} [${returns.citation}].` };
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-knowledge-desk", turns: [answerFromMemory] }, maxCalls: 1 });
}

export async function askKnowledgeDesk(store, question, { model = createModel(), orgId = "acme" } = {}) {
  return runAgent(
    {
      name: "Knowledge desk",
      instructions:
        "Answer from the memory context only. After each fact, copy its [mem:...] tag exactly. " +
        "If the memory does not contain the answer, say you could not find it.",
      model: model.id,
      memory: MEMORY_POLICY
    },
    question,
    { providers: [model], memory: store, run: { orgId } }
  );
}

// 5. Citations. The model only sees [mem:<id>] tags; the page URL and the row key live on the
//    recalled record's metadata. Swap each tag for a numbered source you can link to.
export function withSources(result) {
  const sources = [];
  const content = result.content.replace(/\[mem:([^\]]+)\]/g, (tag, id) => {
    const record = (result.memoriesRecalled ?? []).find((candidate) => candidate.id === id);
    if (record === undefined) return tag;
    const { sourceUri, sourceUnit } = record.metadata.ingest;
    sources.push({ id, sourceUri, unit: sourceUnit?.key ?? sourceUnit?.label });
    return `[${sources.length}]`;
  });
  return { content, sources };
}

if (isMain(import.meta.url)) {
  const store = new InMemoryMemoryStore();

  const site = createFakeSite();
  const web = await syncWebsite(store, { site });
  console.log(`website: ${web.receipt.documentCount} pages -> ${web.receipt.recordCount} records; fetched ${site.fetched.length} URLs`);
  for (const skip of web.log.skipped) console.log(`  skipped ${skip.url}: ${skip.reason}`);
  for (const item of web.log.boilerplate.evidence) console.log(`  template removed (${item.pages} pages): ${item.sample}`);

  const db = await syncDatabase(store, createErpDatabase());
  console.log(`database: ${db.documentCount} query -> ${db.recordCount} records`);

  const result = await askKnowledgeDesk(store, "Who owns the Tejo Pulp contract, and can a customer return unopened paper?");
  const { content, sources } = withSources(result);
  console.log("answer:", content);
  sources.forEach((source, index) => console.log(`  [${index + 1}] ${source.sourceUri} (${source.unit})`));
}
