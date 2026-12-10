/**
 * The weekly docs link job (external-links.mjs): what it reads out of a page, what it fetches and
 * how it classifies the answer, and the issue body it writes. No test here touches the network:
 * requests go to a loopback server or to a stub `fetch`.
 *
 *     node --test scripts/docs/evidence/external-links.test.mjs
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { checkedOnRows, externalLinks, skipReason } from "./_markdown-links.mjs";
import { checkUrl, main, resolveSources, staleRows } from "./external-links.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-docs-links-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const FENCE = "```";

test("links are read from prose only, and end where Markdown ends them", () => {
  const page = [
    "---",
    "canonical: https://front.matter.dev/page",
    "---",
    "[![CI](https://badge.vendor.dev/ci.svg?branch=main)](https://ci.vendor.dev/runs)",
    "See https://en.wikipedia.org/wiki/Fold_(higher-order_function). Also (https://docs.vendor.dev/a).",
    "Inline `curl https://code.span.dev/x` is code, <https://auto.vendor.dev/p> is a link,",
    '[titled](https://titled.vendor.dev/t "Title") and <a href="https://raw.vendor.dev/h">raw</a>.',
    "<!-- https://comment.dev/one -->",
    "<!--",
    "https://comment.dev/two",
    "-->",
    `${FENCE}bash`,
    "curl https://fence.dev/x",
    FENCE,
    "[ref]: https://ref.vendor.dev/r",
    "| Name | Link |",
    "| --- | --- |",
    "| a | https://table.vendor.dev/cell |"
  ].join("\n");
  assert.deepEqual(externalLinks(page), [
    { url: "https://badge.vendor.dev/ci.svg?branch=main", line: 4 },
    { url: "https://ci.vendor.dev/runs", line: 4 },
    { url: "https://en.wikipedia.org/wiki/Fold_(higher-order_function)", line: 5 },
    { url: "https://docs.vendor.dev/a", line: 5 },
    { url: "https://auto.vendor.dev/p", line: 6 },
    { url: "https://titled.vendor.dev/t", line: 7 },
    { url: "https://raw.vendor.dev/h", line: 7 },
    { url: "https://ref.vendor.dev/r", line: 15 },
    { url: "https://table.vendor.dev/cell", line: 18 }
  ]);
});

test("loopback, example, templated and skipped-prefix URLs are never fetched", () => {
  const skip = ["https://github.com/future-agi/omega"];
  for (const url of [
    "http://127.0.0.1:8787/v1",
    "http://localhost:11434",
    "http://[::1]:9000/",
    "http://192.168.1.10/x",
    "https://models.example/v1",
    "https://acme.test/hook",
    "https://api.example.com/v1",
    "https://agent.internal/x",
    "https://${HOST}/v1",
    "https://…",
    "https://github.com/future-agi/omega/blob/dev/README.md",
    "https://github.com/future-agi/omega"
  ]) {
    assert.ok(skipReason(url, skip), `${url} should be skipped`);
  }
  for (const url of ["https://github.com/future-agi/omega-other", "https://docs.langchain.com/oss", "https://example.co/x"]) {
    assert.equal(skipReason(url, skip), null, url);
  }
});

test('"Checked on" rows: dates are read per row, and stale or missing ones are flagged', () => {
  const page = [
    "# From LangChain",
    "",
    "| LangChain | Omega | **Checked on** |",
    "| --- | --- | --- |",
    "| `createAgent` | `agent()` | [2026-09-20](https://docs.langchain.com/oss/javascript/langchain/agents) |",
    "| [Middleware](https://docs.langchain.com/mw) | none | 2026-05-01 |",
    "| Interrupts | approvals | not yet |",
    "",
    "| Other | Table |",
    "| --- | --- |",
    "| 2020-01-01 | ignored: no Checked on column |"
  ].join("\n");
  const rows = checkedOnRows(page);
  assert.deepEqual(rows.map((row) => [row.line, row.label, row.date, row.url]), [
    [5, "createAgent", "2026-09-20", "https://docs.langchain.com/oss/javascript/langchain/agents"],
    [6, "Middleware", "2026-05-01", null],
    [7, "Interrupts", null, null]
  ]);
  const stale = staleRows(rows, { today: "2026-09-24", maxAgeDays: 90 });
  assert.deepEqual(stale.map((row) => [row.label, row.problem, row.ageDays]), [
    ["Middleware", "older than 90 days", 146],
    ["Interrupts", "no date", null]
  ]);
  assert.deepEqual(staleRows(rows.slice(0, 1), { today: "2026-12-19", maxAgeDays: 90 }), [], "exactly 90 days old is still fresh");
  assert.equal(staleRows(rows.slice(0, 1), { today: "2026-12-20", maxAgeDays: 90 }).length, 1);
});

/** A loopback server with one route per outcome. */
async function statusServer(t) {
  const server = createServer((request, response) => {
    const route = new URL(request.url, "http://x").pathname;
    if (route === "/ok") return response.writeHead(200).end("ok");
    if (route === "/gone") return response.writeHead(404).end();
    if (route === "/moved") return response.writeHead(301, { location: "/ok" }).end();
    if (route === "/no-head") return response.writeHead(request.method === "HEAD" ? 405 : 200).end();
    if (route === "/robots") return response.writeHead(403).end();
    if (route === "/down") return response.writeHead(503).end();
    if (route === "/hang") return undefined; // never answers
    return response.writeHead(500).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("a link is ok, broken or not verified, with a GET after a refused HEAD and a retry after a 5xx", async (t) => {
  const base = await statusServer(t);
  const check = (route, options = {}) => checkUrl(`${base}${route}`, { retryDelayMs: 0, timeoutMs: 2_000, ...options });
  assert.deepEqual(await check("/ok#section"), { result: "ok", status: 200, detail: "200" });
  assert.deepEqual(await check("/moved"), { result: "ok", status: 200, detail: "200" });
  assert.deepEqual(await check("/no-head"), { result: "ok", status: 200, detail: "200" });
  assert.deepEqual(await check("/gone"), { result: "broken", status: 404, detail: "404" });
  assert.equal((await check("/robots")).result, "unverified");
  assert.deepEqual(await check("/down"), { result: "unverified", status: 503, detail: "503 twice: the site did not answer" });
  const hang = await check("/hang", { timeoutMs: 150 });
  assert.equal(hang.result, "unverified");
  assert.match(hang.detail, /no answer in 0\.15 s, twice/);
});

/** A fixture repository with public docs, and a stub fetch that answers by URL. */
function fixture(name, files) {
  const root = path.join(scratch, name);
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), content);
  }
  return root;
}
const STATUSES = { "https://docs.vendor.dev/ok": 200, "https://docs.vendor.dev/gone": 404, "https://docs.vendor.dev/blocked": 403 };
const stubFetch = async (url) => ({ status: STATUSES[url] ?? 500, body: null });
/** Output sinks: never stub process.stdout, which node --test uses to report results. */
const quiet = { stdout: { write: () => true }, stderr: { write: () => true } };

test("the job reads the public docs, reports broken links and stale dates, and exits 1", async () => {
  const root = fixture("repo", {
    "README.md": "[ok](https://docs.vendor.dev/ok) and the [repo](https://github.com/future-agi/omega/blob/dev/x.md).\n",
    "docs/public-docs/guides/a.md": "Gone: https://docs.vendor.dev/gone, blocked: https://docs.vendor.dev/blocked.\n",
    "docs/public-docs/get-started/migrate/from-x.md": "| X | Omega | Checked on |\n| --- | --- | --- |\n| run | runAgent | 2026-01-02 |\n",
    "docs/public-docs/_templates/t.md": "https://docs.vendor.dev/template-only\n",
    "examples/cookbook/01-a/README.md": "Again https://docs.vendor.dev/gone\n",
    "packages/core/README.md": "Local http://127.0.0.1:8787 is skipped.\n"
  });
  assert.deepEqual(resolveSources(root, ["docs/public-docs", "README.md", "examples/cookbook/*/README.md", "packages/*/README.md"]), [
    "README.md",
    "docs/public-docs/get-started/migrate/from-x.md",
    "docs/public-docs/guides/a.md",
    "examples/cookbook/01-a/README.md",
    "packages/core/README.md"
  ]);
  const body = path.join(root, "out/issue.md");
  const json = path.join(root, "out/report.json");
  const code = await main(["--today", "2026-09-24", "--body-file", body, "--json", json], { root, env: { GITHUB_SHA: "abc123" }, fetchImpl: stubFetch, ...quiet });
  assert.equal(code, 1);
  const text = readFileSync(body, "utf8");
  assert.match(text, /^<!-- omega-docs-links-report -->/);
  assert.match(text, /Checked 3 external link\(s\) in 5 page\(s\) and 1 "Checked on" date\(s\) at `abc123` on 2026-09-24/);
  assert.match(text, /### Broken links \(1\)\n\n\| Link \| Status \| Where \|\n\| --- \| --- \| --- \|\n\| https:\/\/docs\.vendor\.dev\/gone \| 404 \| `docs\/public-docs\/guides\/a\.md:1`, `examples\/cookbook\/01-a\/README\.md:1` \|/);
  assert.match(text, /\| `docs\/public-docs\/get-started\/migrate\/from-x\.md:3` \| run \| 2026-01-02 \| older than 90 days \(265 days\) \|/);
  assert.match(text, /<details><summary>Not verified \(1\)[^\n]*\n\n[^\n]*\n[^\n]*\n\| https:\/\/docs\.vendor\.dev\/blocked \| 403: the site refuses automated requests/);
  assert.doesNotMatch(text, /template-only|github\.com\/future-agi\/omega\/blob|127\.0\.0\.1/);
  const report = JSON.parse(readFileSync(json, "utf8"));
  assert.equal(report.findings, 2);
  assert.equal(report.links.length, 3);
});

test("a clean run exits 0, and --list never fetches", async () => {
  const root = fixture("clean", { "docs/public-docs/index.md": "Fine: https://docs.vendor.dev/ok\n" });
  const body = path.join(root, "out/issue.md");
  assert.equal(await main(["--today", "2026-09-24", "--body-file", body], { root, env: {}, fetchImpl: stubFetch, ...quiet }), 0);
  assert.match(readFileSync(body, "utf8"), /### Broken links \(0\)\n\nNone\./);
  const noFetch = async () => {
    throw new Error("--list must not fetch");
  };
  assert.equal(await main(["--list"], { root, env: {}, fetchImpl: noFetch, ...quiet }), 0);
  assert.equal(await main(["--max-age-days", "0"], { root, env: {}, fetchImpl: stubFetch, ...quiet }), 2, "bad arguments exit 2");
  assert.equal(await main(["--paths", "nothing-here"], { root, env: {}, fetchImpl: stubFetch, ...quiet }), 2, "no files to read exits 2");
});
