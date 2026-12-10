/**
 * Split search shards (search/index.mjs shardPostings, search/query.mjs termShard and
 * wordShards): a prefix whose shard would be heavy is sharded by more characters, and a
 * query still ranks exactly as it would on an unsplit index, while a word downloads only
 * the shards it can match. A typo, which may differ from its term in the third character,
 * loads every shard of its first two characters, after its own shards show no spelling.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { buildSearchIndex, INDEX_VERSION, SHARD_BYTES, shardPostings } from "../search/index.mjs";
import { decodeShard, indexView, neededShards, parseQuery, rank, termShard, wordShards } from "../search/query.mjs";
import { build, makeFixture } from "./_fixture.mjs";

/** Postings for a list of terms: two docs each, ascending, with varied scores. */
function postingsOf(terms) {
  const postings = new Map();
  terms.forEach((term, at) => postings.set(term, [at % 7, 1 + (at % 20), 10 + (at % 5), 1 + (at % 3)]));
  return postings;
}

const TERMS = [
  "re", "read", "reader", "readers", "readme", "record", "records", "recording", "recordfield",
  "recall", "recalls", "receipt", "receipts", "retry", "retries", "retention", "result", "results",
  "resume", "resolve", "resource", "resources", "rest", "red", "ref", "refs", "reference", "rev",
  "omega", "omega_offline", "omega_home", "omega.run", "--trace-out", "--trace", "ap", "approval",
  "approvals", "apply", "policy", "policies", "handler", "handlers", "日本", "日本語"
];

function viewOf(postings, limit) {
  const { shards, split } = shardPostings(postings, limit);
  const meta = { v: INDEX_VERSION, docs: 15, shards: [...shards.keys()], split, pages: [["A", "a.html", "", 0, 0], ["B", "b.html", "", 8, 0]], help: [] };
  return { meta, shards, view: indexView(meta, (key) => decodeShard(shards.get(key))) };
}

/** What rank() returns, with each word's tokens as a set: a split index may list them in another order. */
function comparable(result) {
  return { ...result, words: result.words.map((word) => ({ term: word.term, tokens: [...word.tokens].sort() })) };
}

const QUERIES = [
  "record", "records", "recording", "recordfield", "recrod", "recordfeild", "retyr", "retires", "reuslt",
  "re", "re ", "rec", "reco", "res", "resu", "record retry", "retry record ", "resource policy", "readme zzz",
  "omega_offline", "omega_ofline", "omega", "omeg", "--trace-out", "--trace", "aproval", "approval handler",
  "handlers approvals", "日本", "日本語", "zzzz", "r", "ref", "refs", "rev"
];

test("shardPostings splits a heavy prefix by the next character, down to a single term, and keys stay in order", () => {
  const postings = postingsOf(TERMS);
  const whole = shardPostings(postings, Infinity);
  assert.deepEqual(whole.split, [], "under the limit nothing is split");
  assert.deepEqual([...whole.shards.keys()], [...new Set(TERMS.map((term) => Array.from(term).slice(0, 2).join("")))].sort());

  const { shards, split } = shardPostings(postings, 40);
  assert.ok(split.includes("re") && split.includes("rec") && split.includes("omega"), `split: ${split.join(" ")}`);
  assert.deepEqual(split, [...split].sort(), "split prefixes are in order");
  assert.deepEqual([...shards.keys()], [...shards.keys()].sort(), "shard keys are in order");
  assert.deepEqual(Object.keys(shards.get("re")), ["re"], "a split prefix's own shard holds only the term equal to it");
  const all = [...shards.values()].flatMap((shard) => Object.keys(shard));
  assert.deepEqual(all.sort(), [...TERMS].sort(), "every term is in exactly one shard");
  for (const [key, shard] of shards) {
    for (const term of Object.keys(shard)) assert.equal(termShard({ split }, term), key, `${term} is looked up in ${key}`);
  }
  assert.equal(termShard({ split }, "recordfield"), termShard({ split }, "recordfield"));
  assert.equal(termShard({ split: [] }, "record"), "re", "with nothing split, a term's shard is its first two characters");
});

test("a split index ranks every query exactly as the unsplit index does", () => {
  const postings = postingsOf(TERMS);
  const whole = viewOf(postings, Infinity);
  for (const limit of [30, 40, 80, 200, 1000]) {
    const split = viewOf(postings, limit);
    assert.ok(limit > 200 || split.meta.split.length > 0, `limit ${limit} splits something`);
    for (const text of QUERIES) {
      assert.deepEqual(comparable(rank(split.view, text)), comparable(rank(whole.view, text)), `limit ${limit}: ${JSON.stringify(text)}`);
    }
  }
});

test("a word loads only its own shards, and the typo shards only once its own show no spelling", () => {
  const { meta, shards } = viewOf(postingsOf(TERMS), 40);
  const family = meta.shards.filter((key) => key.startsWith("re"));
  const loaded = new Map();
  const view = indexView(meta, (key) => loaded.get(key) ?? null);
  const loadAll = (text) => {
    let rounds = 0;
    for (;;) {
      const missing = neededShards(meta, text, view).filter((key) => !loaded.has(key));
      if (missing.length === 0) return rounds;
      rounds += 1;
      for (const key of missing) loaded.set(key, decodeShard(shards.get(key)));
    }
  };

  assert.equal(loadAll("record "), 1);
  const spellings = [...new Set(["record", "records", "recordes"].map((term) => termShard(meta, term)))].filter((key) => meta.shards.includes(key));
  assert.deepEqual([...loaded.keys()].sort(), spellings.sort(), "an exact word loads the shards of its spellings, and no others");
  assert.ok(loaded.size < family.length);

  loaded.clear();
  assert.equal(loadAll("recrod "), 1, "a word whose own shard does not exist cannot be spelled, so it asks for the typo shards at once");
  assert.deepEqual([...loaded.keys()].sort(), family.sort());

  // With a larger limit, `retyr` lands in the existing shard `ret`, which does not hold it:
  // it is undecided until that shard is loaded, and the typo shards come in a second round.
  const coarse = viewOf(postingsOf(TERMS), 80);
  assert.ok(coarse.meta.split.includes("re") && coarse.meta.shards.includes("ret"));
  const coarseLoaded = new Map();
  const coarseView = indexView(coarse.meta, (key) => coarseLoaded.get(key) ?? null);
  assert.deepEqual(wordShards(coarse.meta, parseQuery("retyr ")[0], () => null), ["ret"], "undecided until its own shard is loaded");
  let rounds = 0;
  for (;;) {
    const missing = neededShards(coarse.meta, "retyr ", coarseView).filter((key) => !coarseLoaded.has(key));
    if (missing.length === 0) break;
    rounds += 1;
    for (const key of missing) coarseLoaded.set(key, decodeShard(coarse.shards.get(key)));
  }
  assert.equal(rounds, 2);
  assert.deepEqual([...coarseLoaded.keys()].sort(), coarse.meta.shards.filter((key) => key.startsWith("re")).sort());
  assert.ok(rank(coarseView, "retyr ").words[0].tokens.includes("retry"), "and the typo is corrected");

  loaded.clear();
  loadAll("re");
  assert.deepEqual([...loaded.keys()].sort(), family.sort(), "a two-character word being typed matches every term it starts");

  loaded.clear();
  loadAll("resu");
  assert.ok(loaded.size < family.length && [...loaded.keys()].every((key) => key.startsWith("res")), `resu loaded ${[...loaded.keys()]}`);

});

/** A page whose `re…` terms weigh more than SHARD_BYTES, so the built index splits the prefix. */
function heavyPage() {
  const rows = ["# Retention reference", "", "## Fields", "", "| Field | Meaning |", "| --- | --- |"];
  for (let at = 0; at < 1600; at += 1) rows.push(`| \`retentionField${String(at).padStart(4, "0")}\` | Kept for record ${at}. |`);
  rows.push("", "## Retry", "", "The `retryPolicy` option retries a failed call.");
  return rows.join("\n");
}

/** The emitted engine, run as a browser runs it, counting the files a first search loads. */
async function engineSearch(out, text) {
  const context = vm.createContext({});
  context.window = context;
  const loaded = [];
  context.OmegaSearch = {
    inject(src, onError) {
      const file = path.join(out, ...src.split("/"));
      if (!existsSync(file)) return onError();
      loaded.push([src, statSync(file).size]);
      vm.runInContext(readFileSync(file, "utf8"), context, { filename: src });
    }
  };
  vm.runInContext(readFileSync(path.join(out, "search", "engine.js"), "utf8"), context, { filename: "search/engine.js" });
  const found = JSON.parse(JSON.stringify(await context.OmegaSearch.search(text)));
  return { found, loaded };
}

test("the emitted engine loads a split index's shards on demand and ranks as the build-side modules do", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/retention.md": heavyPage() });
  const result = await build(fixture);
  const index = buildSearchIndex(result);
  assert.ok(index.meta.split.includes("re"), `the fixture splits re (split: ${index.meta.split.join(" ")})`);
  const family = index.meta.shards.filter((key) => key.startsWith("re"));
  const view = indexView(index.meta, (key) => decodeShard(index.shards.get(key)));
  for (const text of ["retentionField0042", "retryPolicy", "retentoinField0042", "re", "retention record", "record"]) {
    const { found, loaded } = await engineSearch(fixture.out, text);
    assert.deepEqual(found.result, JSON.parse(JSON.stringify(rank(view, text))), text);
    assert.ok(found.pages.length > 0, `${text} found nothing`);
    const shardFiles = loaded.filter(([src]) => /^search\/t-re/.test(src));
    if (text === "retentionField0042" || text === "retryPolicy") {
      assert.ok(shardFiles.length < family.length, `${text} loaded ${shardFiles.length} of ${family.length} re shards`);
      const bytes = shardFiles.reduce((sum, [, size]) => sum + size, 0);
      assert.ok(bytes <= SHARD_BYTES + 1024, `${text} downloaded ${bytes} bytes of re shards`);
    }
    if (text === "retentoinField0042" || text === "re") assert.equal(shardFiles.length, family.length, `${text} loads every re shard`);
  }
});
