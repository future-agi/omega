// The live keyless searches, replayed: each recording under recorded/ was made by record.ts against
// the real service (DuckDuckGo on the internet, SearXNG in Docker). The replay runs the same
// provider code on the recorded bytes and must print, line for line, what the live run printed.
// The live runs themselves are packages/core/src/web-search-providers.live.test.ts (DuckDuckGo) and
// web-search-providers.docker.test.ts (SearXNG).
import assert from "node:assert/strict";
import { test } from "node:test";
import { replay } from "./replay.ts";

for (const provider of ["duckduckgo", "searxng"]) {
  test(`${provider}: the replay prints what the live run printed`, async (t) => {
    t.mock.method(console, "log", () => {});
    const { recording, run } = await replay(provider);
    assert.deepEqual(run.lines, recording.printed);
    assert.equal(run.providerId, provider);
    assert.ok(run.results.length > 0, "the live run found results");
    for (const r of run.results) assert.match(r.url, /^https?:\/\//);
  });
}

test("duckduckgo: the keyless run read the Instant Answer API, then the HTML results page", async (t) => {
  t.mock.method(console, "log", () => {});
  const { exchanges } = (await replay("duckduckgo")).recording;
  assert.deepEqual(exchanges.map((e) => `${e.method} ${new URL(e.url).host} ${e.status}`), [
    "GET api.duckduckgo.com 200",
    "POST html.duckduckgo.com 200"
  ]);
});

test("searxng: one GET to <server>/search with format=json", async (t) => {
  t.mock.method(console, "log", () => {});
  const { recording } = await replay("searxng");
  assert.equal(recording.exchanges.length, 1);
  const url = new URL(recording.exchanges[0]!.url);
  assert.equal(url.pathname, "/search");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(recording.exchanges[0]!.status, 200);
});

test("record.ts keeps a run that replay.ts can play back (a SearXNG-shaped server on loopback)", async (t) => {
  t.mock.method(console, "log", () => {});
  const { createServer } = await import("node:http");
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { record, liveEnv } = await import("./record.ts");
  const { replayFetch } = await import("./recording.ts");
  const { main } = await import("./search.ts");

  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ results: [{ title: "Test runner", url: "https://nodejs.org/api/test.html", content: "node:test" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    const file = path.join(mkdtempSync(path.join(tmpdir(), "search-record-")), "searxng.json");
    const recorded = await record("searxng", liveEnv("searxng", `http://127.0.0.1:${port}`), file);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), recorded);
    assert.equal(recorded.exchanges.length, 1);
    const { fetchImpl, unused } = replayFetch(recorded);
    const replayed = await main({ ...recorded.env }, fetchImpl);
    assert.deepEqual(replayed.lines, recorded.printed);
    assert.equal(unused(), 0);
  } finally {
    server.close();
  }
});
