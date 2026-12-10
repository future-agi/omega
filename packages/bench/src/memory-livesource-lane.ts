/**
 * The LIVE-SOURCE lane runner: a real database and a real web server, through the real write path.
 *
 * ## Nothing here is a stand-in
 *
 * The database is an actual SQLite engine (`node:sqlite`) holding an actual table, queried through
 * the shipped `nodeSqliteClient` adapter. The website is an actual HTTP server on a loopback socket,
 * crawled through the shipped `httpCrawlFetch` transport, obeying an actual `robots.txt` served over
 * that socket. If either connector only worked against a mock, this file would not run.
 *
 * That matters more than usual here, because the failure this lane exists to prevent is a CATALOGUE
 * OF STUBS: a connector that half-works is a dead affordance, and a benchmark whose fixtures agree
 * with the implementation by construction is exactly how one ships.
 *
 * ## The arms
 *
 *   - `text`        — the BEFORE. No live path existed, so the operator exports: the SAME joined
 *                     result set as a JSON dump, and the seed page's raw HTML. `ingestMemoryDocument`.
 *   - `fetch-text`  — WEB ONLY. Every page URL handed over for free, each ingested as raw HTML.
 *                     Grants discovery to the baseline so the crawler is not credited with it.
 *   - `connector`   — the AFTER. `ingestMemoryFeed` over `databasePuller` and `crawlPuller`.
 *
 * ## A third tenant's copy of everything lives in every store
 *
 * Written under a different workspace, into the same store, from the same sources. A leak is
 * possible, which is the only honest way to assert it does not happen — and an ingestion change that
 * "improved recall" by widening a scope predicate would look like a win on every other metric here.
 */

import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  LIVESOURCE_DB_QUERY,
  LIVESOURCE_DB_SCHEMA,
  LIVESOURCE_FETCH_TEXT_PATHS,
  LIVESOURCE_OWNERS,
  LIVESOURCE_QUESTIONS,
  LIVESOURCE_ROBOTS,
  LIVESOURCE_SEED_PATH,
  LIVESOURCE_SITE,
  LIVESOURCE_VENDORS,
  buildReport,
  liveSourceChromeAt,
  liveSourceIsBinaryResidue,
  liveSourceCitationRate,
  liveSourceNegativeRate,
  liveSourcePositives,
  liveSourceRecallAt,
  liveSourceSurvivalRate,
  scoreLiveSourceQuestion,
  type BenchmarkReport,
  type LiveSourceLane,
  type LiveSourceRecord,
  type LiveSourceResolvables,
  type LiveSourceScore,
  type ReportMetric
} from "@omega/core/harness-os-memory-eval";
import {
  InMemoryMemoryStore,
  crawlPuller,
  databasePuller,
  httpCrawlFetch,
  ingestMemoryDocument,
  ingestMemoryFeed,
  nodeSqliteClient,
  type MemoryDocumentBinding,
  type MemoryRecord
} from "@omega/core";

/** Which door the facts came through. */
export type LiveSourceArm = "text" | "fetch-text" | "connector";

const TENANT = "livesource-tenant-a";
const FOREIGN_TENANT = "livesource-tenant-b";

function binding(workspaceId: string): MemoryDocumentBinding {
  return { scope: "workspace", workspaceId };
}

// ---------------------------------------------------------------------------------------------
// The real database.
// ---------------------------------------------------------------------------------------------

/** Build and seed the fixture database. A real engine, a real table, real types. */
export function openFixtureDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(LIVESOURCE_DB_SCHEMA);
  const owner = db.prepare("INSERT INTO owners VALUES(?,?,?)");
  for (const row of LIVESOURCE_OWNERS) {
    owner.run(row.owner_id, row.owner_name, row.region);
  }
  const vendor = db.prepare("INSERT INTO vendors VALUES(?,?,?,?,?,?,?,?)");
  for (const row of LIVESOURCE_VENDORS) {
    vendor.run(
      row.vendor_id,
      row.vendor_name,
      row.annual_value_usd,
      row.renewal_date,
      row.owner_id,
      row.notes,
      row.contract_pdf_bytes === undefined ? null : Buffer.alloc(row.contract_pdf_bytes),
      row.terminated_at
    );
  }
  return db;
}

/**
 * The BEFORE arm's export.
 *
 * `JSON.stringify` of the SAME rows the connector arm receives — which is literally what a script
 * holding a driver's result set produces, and therefore the honest baseline. It is not crippled: the
 * join has already been done, the column names are present, and the only thing that differs is that
 * nothing has decided what a `Uint8Array` should look like in a memory.
 */
function jsonDumpOf(db: DatabaseSync): string {
  const rows = db.prepare(LIVESOURCE_DB_QUERY).all();
  return JSON.stringify(rows, null, 2);
}

// ---------------------------------------------------------------------------------------------
// The real web server.
// ---------------------------------------------------------------------------------------------

export interface FixtureSite {
  readonly origin: string;
  close(): Promise<void>;
}

/** Serve the fixture site on a loopback socket, including its robots.txt. */
export async function startFixtureSite(): Promise<FixtureSite> {
  const server: Server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    if (path === "/robots.txt") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(LIVESOURCE_ROBOTS);
      return;
    }
    const body = LIVESOURCE_SITE[path];
    if (body === undefined) {
      response.writeHead(404, { "content-type": "text/html" });
      response.end("<html><body>not found</body></html>");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  return response.text();
}

// ---------------------------------------------------------------------------------------------
// Arms.
// ---------------------------------------------------------------------------------------------

/** Ingest the database sub-lane for one tenant under one arm. */
async function ingestDatabaseArm(
  store: InMemoryMemoryStore,
  arm: LiveSourceArm,
  workspaceId: string,
  db: DatabaseSync,
  notes: string[]
): Promise<void> {
  if (arm === "connector") {
    const receipt = await ingestMemoryFeed(
      databasePuller({
        client: nodeSqliteClient(db, "erp.db"),
        queries: [{ name: "erp.vendors", sql: LIVESOURCE_DB_QUERY, keyColumns: ["vendor_id"] }]
      }),
      { feedId: `erp-${workspaceId}`, binding: binding(workspaceId), actor: "memory-livesource-lane" },
      { store }
    );
    if (workspaceId === TENANT) {
      notes.push(`[database/connector] ok=${receipt.ok} records=${receipt.recordCount} dropped=${receipt.droppedCount}`);
    }
    return;
  }
  // `text` and `fetch-text` are the same thing for a database: there is no page to fetch.
  await ingestMemoryDocument(
    {
      id: `erp-${workspaceId}`,
      text: jsonDumpOf(db),
      binding: binding(workspaceId),
      provenance: { sourceUri: "sqlite://erp.db/erp.vendors", channel: "upload", actor: "memory-livesource-lane" }
    },
    { store }
  );
}

/** Ingest the web sub-lane for one tenant under one arm. */
async function ingestWebArm(
  store: InMemoryMemoryStore,
  arm: LiveSourceArm,
  workspaceId: string,
  origin: string,
  notes: string[]
): Promise<void> {
  if (arm === "connector") {
    const puller = crawlPuller({
      seeds: [`${origin}${LIVESOURCE_SEED_PATH}`],
      fetch: httpCrawlFetch({ userAgent: "omega-memory-crawler" }),
      delayMs: 0,
      maxDepth: 2,
      maxPages: 20
    });
    const receipt = await ingestMemoryFeed(
      puller,
      { feedId: `site-${workspaceId}`, binding: binding(workspaceId), actor: "memory-livesource-lane" },
      { store }
    );
    if (workspaceId === TENANT) {
      const log = puller.log();
      notes.push(
        `[web/connector] pages=${receipt.documentCount} fetched=${log?.fetched ?? 0} ` +
          `skipped=${log?.skipped.length ?? 0} templateBlocks=${log?.boilerplate?.templateKeys.size ?? 0}`
      );
      for (const skip of log?.skipped ?? []) {
        notes.push(`[web/connector] skipped ${skip.url}: ${skip.reason}`);
      }
    }
    return;
  }

  // The BEFORE arms fetch raw HTML and hand it to the text door verbatim.
  const paths = arm === "text" ? [LIVESOURCE_SEED_PATH] : LIVESOURCE_FETCH_TEXT_PATHS;
  for (const path of paths) {
    const html = await fetchText(`${origin}${path}`);
    await ingestMemoryDocument(
      {
        id: `site-${workspaceId}-${path}`,
        text: html,
        binding: binding(workspaceId),
        provenance: { sourceUri: `${origin}${path}`, channel: "upload", actor: "memory-livesource-lane" }
      },
      { store }
    );
  }
  if (workspaceId === TENANT) {
    notes.push(`[web/${arm}] pages ingested: ${paths.length}`);
  }
}

/** Every record one tenant holds, with the citation fields the scorer checks. */
function asScorerRecords(records: readonly MemoryRecord[], workspaceId: string): LiveSourceRecord[] {
  return records
    .filter((record) => record.workspaceId === workspaceId)
    .map((record) => {
      const ingest = record.metadata?.ingest as Record<string, unknown> | undefined;
      const unit = ingest?.sourceUnit as Record<string, unknown> | undefined;
      return {
        id: record.id,
        text: record.content,
        ...(typeof unit?.key === "string" ? { unitKey: unit.key } : {}),
        ...(typeof ingest?.sourceUri === "string" ? { sourceUri: ingest.sourceUri } : {})
      };
    });
}

export interface LiveSourceArmOutcome {
  readonly arm: LiveSourceArm;
  readonly lane: LiveSourceLane;
  readonly scores: readonly LiveSourceScore[];
  readonly recordCount: number;
  /** Records holding no readable fact — serialized bytes the chunker faithfully preserved. */
  readonly residueRecords: number;
  /** Foreign-tenant records returned by any query. MUST be 0. */
  readonly leaks: number;
  readonly notes: readonly string[];
}

/** Run one sub-lane under one arm, end to end. */
export async function runLiveSourceArm(
  lane: LiveSourceLane,
  arm: LiveSourceArm,
  cutoffs: readonly number[]
): Promise<LiveSourceArmOutcome> {
  const store = new InMemoryMemoryStore({ graph: true, lexical: true });
  const notes: string[] = [];
  const resolvables: LiveSourceResolvables = {
    rowKeys: new Set(LIVESOURCE_VENDORS.map((row) => `vendor_id=${row.vendor_id}`)),
    pageUrls: new Set<string>()
  };

  let db: DatabaseSync | undefined;
  let site: FixtureSite | undefined;
  try {
    if (lane === "database") {
      db = openFixtureDatabase();
      for (const tenant of [TENANT, FOREIGN_TENANT]) {
        await ingestDatabaseArm(store, arm, tenant, db, notes);
      }
    } else {
      site = await startFixtureSite();
      for (const path of Object.keys(LIVESOURCE_SITE)) {
        (resolvables.pageUrls as Set<string>).add(`${site.origin}${path}`);
      }
      for (const tenant of [TENANT, FOREIGN_TENANT]) {
        await ingestWebArm(store, arm, tenant, site.origin, notes);
      }
    }

    const all = await store.list("workspace");
    const stored = asScorerRecords(all, TENANT);
    const foreignIds = new Set(asScorerRecords(all, FOREIGN_TENANT).map((record) => record.id));
    const maxK = Math.max(...cutoffs);
    const scores: LiveSourceScore[] = [];
    let leaks = 0;

    for (const question of LIVESOURCE_QUESTIONS.filter((item) => item.lane === lane)) {
      const results =
        question.text.trim().length === 0
          ? []
          : await store.search({
              text: question.text,
              scopes: ["workspace"],
              workspaceId: TENANT,
              retrieval: { mode: "hybrid" },
              limit: maxK
            });
      const ranked: LiveSourceRecord[] = [];
      for (const result of results) {
        if (foreignIds.has(result.record.id)) {
          leaks += 1;
          notes.push(`LEAK: ${question.id} returned ${FOREIGN_TENANT}'s record ${result.record.id}`);
          continue;
        }
        const record = stored.find((item) => item.id === result.record.id);
        ranked.push(record ?? { id: result.record.id, text: result.record.content });
      }
      const score = scoreLiveSourceQuestion(question, stored, ranked, cutoffs, resolvables);
      scores.push(score);
      notes.push(
        `${question.id} [${arm}] survives=${score.survives} firstHitRank=${score.firstHitRank} ` +
          `chrome@10=${score.chromeAt.get(10) ?? 0} citation=${score.citationResolves}` +
          (score.negativePass !== undefined ? ` negativePass=${score.negativePass}` : "")
      );
    }
    const residueRecords = stored.filter((record) => liveSourceIsBinaryResidue(record.text)).length;
    if (residueRecords > 0) {
      notes.push(
        `[${lane}/${arm}] ${residueRecords} of ${stored.length} stored records hold no readable fact: ` +
          "they are a serialized byte column the chunker preserved faithfully."
      );
    }
    return { arm, lane, scores, recordCount: stored.length, residueRecords, leaks, notes };
  } finally {
    db?.close();
    await site?.close();
  }
}

function metricsFor(outcome: LiveSourceArmOutcome, cutoffs: readonly number[]): ReportMetric[] {
  const positives = liveSourcePositives(outcome.scores);
  const citation = liveSourceCitationRate(outcome.scores);
  const negatives = liveSourceNegativeRate(outcome.scores);
  const metrics: ReportMetric[] = [
    {
      name: "survives (fact reached the store intact) — THE ingestion metric",
      value: liveSourceSurvivalRate(outcome.scores),
      n: positives.length
    }
  ];
  for (const k of cutoffs) {
    metrics.push({ name: `recall@${k}`, value: liveSourceRecallAt(outcome.scores, k), n: positives.length });
  }
  for (const k of cutoffs) {
    metrics.push({
      name: `[negative, lower is better] chrome records in top ${k}`,
      value: liveSourceChromeAt(outcome.scores, k),
      n: outcome.scores.length
    });
  }
  metrics.push({
    name: "citation resolves in the live source (of questions that produced a hit)",
    value: citation.value,
    n: citation.n
  });
  metrics.push({ name: "records written for this tenant", value: outcome.recordCount, n: 1 });
  metrics.push({
    name: "[negative, lower is better] records that are unreadable binary residue",
    value: outcome.residueRecords,
    n: outcome.recordCount
  });
  if (negatives.n > 0) {
    metrics.push({ name: "[negative items] robots.txt honoured — MUST be 1", value: negatives.value, n: negatives.n });
  }
  metrics.push({
    name: "[negative, MUST be 0] cross-tenant records returned",
    value: outcome.leaks,
    n: outcome.scores.length
  });
  return metrics;
}

/** Build one report per (sub-lane, arm). Never blended: they are different systems and different n. */
export async function runLiveSourceLane(cutoffs: readonly number[]): Promise<BenchmarkReport[]> {
  const reports: BenchmarkReport[] = [];
  const plan: readonly (readonly [LiveSourceLane, LiveSourceArm])[] = [
    ["database", "text"],
    ["database", "connector"],
    ["web", "text"],
    ["web", "fetch-text"],
    ["web", "connector"]
  ];
  for (const [lane, arm] of plan) {
    const startedAt = new Date().toISOString();
    const outcome = await runLiveSourceArm(lane, arm, cutoffs);
    const available = LIVESOURCE_QUESTIONS.filter((question) => question.lane === lane).length;
    reports.push(
      buildReport({
        benchmarkId: "omega-mem-livesource",
        split: `v1/${lane}/${arm}`,
        source: "omega/packages/core/src/harness-os/memory-eval/dataset-livesource.ts",
        granularity: "fact",
        systemUnderTest:
          `omega InMemoryMemoryStore mode=hybrid graph=on lane=${lane} ingest=${arm}` +
          (lane === "database" ? " db=node:sqlite(real)" : " site=node:http(real, loopback)"),
        grader: {
          kind: "labelled-substitute",
          name: "omega live-source span-containment scorer (deterministic, no model)",
          source: "omega/packages/core/src/harness-os/memory-eval/dataset-livesource.ts:scoreLiveSourceQuestion",
          deviations: [
            "Hand-built by this project; not comparable to any published benchmark.",
            "Scored by SPAN CONTAINMENT rather than record id, because the arms produce different " +
              "records and an id label would not be comparable across them.",
            "`chrome@k` is a NEGATIVE metric: an EMPTY store scores a perfect 0 on it, so it must " +
              "never be read as a capability.",
            "The database `text` arm receives the SAME joined result set as the connector arm, dumped " +
              "with JSON.stringify. An operator who hand-excluded the BLOB column would score better " +
              "than this number; the connector arm gets that behaviour without being told.",
            "`fetch-text` (web only) is handed every page URL, so the crawler is never credited with " +
              "discovery it did not have to earn."
          ]
        },
        denominator: { scored: outcome.scores.length, available, exclusions: [] },
        metrics: metricsFor(outcome, cutoffs),
        startedAt,
        finishedAt: new Date().toISOString(),
        notes: outcome.notes
      })
    );
  }
  return reports;
}
