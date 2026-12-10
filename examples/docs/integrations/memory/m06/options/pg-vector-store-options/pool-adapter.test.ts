// A pool adapter carries every statement as plain text: `bindPayload` replaces `:payload` with a
// dollar-quoted literal, the schema arrives as one multi-statement text, and the adapter reads `out`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { pgStandIn, type PgStandIn } from "../../pgvector-stand-in.ts";
import { main, type PgPool } from "./pool-adapter.ts";

// A stand-in pool shaped like node-postgres: it sees only the bound text, answers `{ rows }`, and
// answers a multi-statement text with one result per statement. It unbinds the literal to reach
// the stand-in database.
function poolOver(database: PgStandIn, outAsText = false) {
  const texts: string[] = [];
  let ended = false;
  const pool: PgPool & { texts: string[]; readonly ended: boolean } = {
    texts,
    get ended() {
      return ended;
    },
    async query(text) {
      texts.push(text);
      const literal = /\$(omegapg\w*)\$([\s\S]*?)\$\1\$/.exec(text);
      const sql = literal ? text.split(literal[0]).join(":payload") : text;
      const out = await database.query(sql, literal ? JSON.parse(literal[2]!) : undefined);
      const last = { rows: out === undefined ? [] : [{ out: outAsText ? JSON.stringify(out) : out }] };
      const count = sql.split(";").filter((part) => part.trim() !== "").length;
      return count > 1 ? [...Array.from({ length: count - 1 }, () => ({ rows: [] })), last] : last;
    },
    async end() {
      ended = true;
    }
  };
  return pool;
}

test("the pool receives bound text, and the store opens, writes, indexes and searches through it", async () => {
  const database = pgStandIn();
  const pool = poolOver(database);
  const { indexed, hits } = await main(pool, conceptEmbedder);

  assert.ok(pool.texts[0]!.includes("CREATE EXTENSION") && pool.texts[0]!.includes("CREATE TABLE"), "the schema is one text");
  assert.ok(pool.texts.every((text) => !text.includes(":payload")), "no statement reaches the pool unbound");
  const inserts = pool.texts.filter((text) => text.trimStart().startsWith("INSERT INTO omega_memory_records"));
  assert.equal(inserts.length, 2);
  assert.ok(inserts.every((text) => text.includes("$omegapg$")), "each record travels as a dollar-quoted literal");

  assert.equal(indexed, 2);
  assert.equal(database.vectors.get("omega_memory_vectors")?.size, 2);
  assert.equal(hits[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(hits[0]?.score.toFixed(2), "121.10", "the semantic term came from the stored vector");
  assert.equal(pool.ended, true, "closing the store ends the pool");
});

test("a pool that returns json columns as text ranks the same", async () => {
  const ranked = async (outAsText: boolean) => {
    const { indexed, hits } = await main(poolOver(pgStandIn(), outAsText), conceptEmbedder);
    return { indexed, hits: hits.map((hit) => [hit.record.content, hit.score.toFixed(4)]) };
  };
  const asText = await ranked(true);
  assert.equal(asText.indexed, 2);
  assert.deepEqual(asText, await ranked(false));
});
