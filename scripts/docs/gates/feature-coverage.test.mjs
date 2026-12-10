import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileLedger, extractIdentifiers, parseDestinations } from "./_compile-ledger.mjs";
import { assertClean, check, found, tree, warned } from "./_fixture.mjs";

const LEDGER = "scripts/docs/gates/feature-coverage.json";
const PAGE = "docs/public-docs/how-to/retry.md";
const ledger = (rows) => JSON.stringify({ version: 1, rows });
const row = (overrides) => ({ feature: "demo/F01", name: "Model retry", status: "works_e2e", placement: "E", identifiers: ["retryModel"], destinations: [{ pages: ["how-to/retry"] }], ...overrides });

test("feature-coverage: the clean fixture passes (how-to/retry names retryModel)", (t) => {
  assertClean(t, "feature-coverage");
});

test("feature-coverage: a written destination page that names none of the identifiers fails (known positive)", (t) => {
  const root = tree(t, { [LEDGER]: ledger([row({ identifiers: ["createRetryingModelProvider", "omega model retry"] })]) });
  assert.deepEqual(found(check(root, ["--only", "feature-coverage"]), "feature-coverage"), [[PAGE, "feature-missing", "demo/F01"]]);
});

test("feature-coverage: a destination not written yet is pending (a warning), and fails --release", (t) => {
  const root = tree(t, {
    [LEDGER]: ledger([row({ destinations: [{ pages: ["how-to/not-yet"] }] }), row({ feature: "demo/F02", destinations: [{ pages: ["how-to/pause"] }] }), row({ feature: "demo/F03", placement: "X", destinations: [{ pages: ["how-to/nowhere"] }] })]),
    "docs/public-docs/how-to/pause.md": "# Pause\n<!-- page: type=how-to status=stub -->\n\nPause a workflow.\n"
  });
  const development = check(root, ["--only", "feature-coverage"]);
  assert.equal(development.status, 0, development.stdout);
  assert.deepEqual(warned(development, "feature-coverage"), [
    ["docs/public-docs/how-to/pause.md", "feature-pending", "demo/F02"],
    [LEDGER, "feature-pending", "demo/F01 -> how-to/not-yet"]
  ]);
  assert.equal(check(root, ["--only", "feature-coverage", "--release"]).status, 1);
});

test("feature-coverage: alternatives and globs pass when any page names it; commands match across whitespace", (t) => {
  const root = tree(t, {
    [LEDGER]: ledger([row({ identifiers: ["omega model retry"], destinations: [{ pages: ["how-to/none", "how-to/retry"] }] }), row({ feature: "demo/F02", destinations: [{ glob: "how-to/*" }] })]),
    [PAGE]: (page) => `${page}\nRun \`omega  model\nretry\` to try again.\n`
  });
  assert.deepEqual(found(check(root, ["--only", "feature-coverage"]), "feature-coverage"), []);
});

test("feature-coverage: the ledger compiler parses destinations and identifiers", () => {
  assert.deepEqual(parseDestinations("memory/ingestion; how-to/memory/answer-questions (CRITIC: add; X); index-a-website"), {
    destinations: [{ pages: ["memory/ingestion"] }, { pages: ["how-to/memory/answer-questions"] }, { pages: ["how-to/memory/index-a-website"] }],
    unplaced: []
  });
  assert.deepEqual(parseDestinations("integrations/memory/<pinecone|turbopuffer>; integrations/memory/<backend>#setup; examples disposition table"), {
    destinations: [{ pages: ["integrations/memory/pinecone", "integrations/memory/turbopuffer"] }, { glob: "integrations/memory/*", anchor: "setup" }],
    unplaced: ["examples disposition table"]
  });
  // The ledger's private name for the hosted-server pill never reaches the compiled (public) file.
  assert.deepEqual(parseDestinations(`requires ${"omega"}-ee pill`), { destinations: [], unplaced: ["requires hosted pill"] });
  assert.deepEqual(extractIdentifiers("retrieval.joinCompletion/replyPromotion (stores/memory.ts:12), OMEGA_X_Y, tool_search, omega release report|compare"), [
    "omega release report",
    "omega release compare",
    "joinCompletion",
    "replyPromotion",
    "OMEGA_X_Y",
    "tool_search"
  ]);
  const compiled = compileLedger("area,id,oss,status,name,placement,v2_destination,note\nmemory,F01,oss,works_e2e,Store,E,memory/stores,\n", [{ area: "memory", id: "F01", entry: "InMemoryMemoryStore (stores/memory.ts)" }]);
  assert.deepEqual(compiled[0].identifiers, ["InMemoryMemoryStore"]);
});

test("feature-coverage: the committed ledger is well formed", () => {
  const data = JSON.parse(readFileSync(fileURLToPath(new URL("./feature-coverage.json", import.meta.url)), "utf8"));
  assert.ok(data.rows.length >= 406, "the ledger lost rows"); // 413 less the seven Python SDK rows, removed with the Python SDK
  for (const entry of data.rows) {
    assert.match(entry.feature, /^[\w-]+\/[\w-]+$/);
    assert.ok(Array.isArray(entry.identifiers) && Array.isArray(entry.destinations), entry.feature);
  }
});
