// "Build a SQL analyst", Run it on a real model, Vertex AI tab: the analyst answers on Gemini 3.5 Flash,
// and the answer is checked against a query this test runs itself. The orders table must be unchanged.
// The `vertex:` id goes to core's createProviderFromModel like any other id: this checks the page's command.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/tutorials/sql-analyst/vertex.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkGuardInstalled } from "../../_shared/no-network.ts";

const HERE = import.meta.dirname;
// The working folder is a temp directory, so tsx is named by its resolved path, not looked up from there.
const TSX = import.meta.resolve("tsx");
const KEY = process.env.OMEGA_VERTEX_CREDS || process.env.OMEGA_VERTEX_SA || process.env.GOOGLE_APPLICATION_CREDENTIALS;
const skip = process.env.OMEGA_DOCS_LIVE !== "1" || !KEY
  ? "set OMEGA_DOCS_LIVE=1 and OMEGA_VERTEX_CREDS to a Vertex AI service-account key file"
  : networkGuardInstalled() && "the snippet runner blocks the network; run this file with node --import tsx --test";

/** Run a step file the way the page does, from a fresh working folder, with `env` added. */
function run(cwd: string, file: string, args: string[], env: Record<string, string> = {}, input = "") {
  const out = spawnSync(process.execPath, ["--import", TSX, join(HERE, file), ...args], {
    cwd, env: { ...process.env, OMEGA_VERTEX_CREDS: KEY!, NODE_NO_WARNINGS: "1", ...env }, input, encoding: "utf8", timeout: 300_000
  });
  console.log(`$ ${file} ${args.join(" ")}\n${out.stdout}${out.stderr}`);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

test("05-analyst.ts with vertex:gemini-3.5-flash names the customer who spends the most", { skip, timeout: 600_000 }, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const cwd = mkdtempSync(join(tmpdir(), "omega-sql-vertex-"));
  try {
    const answer = run(cwd, "05-analyst.ts", ["Which customer spends the most?", "vertex:gemini-3.5-flash"], {}, "n\n");
    const db = new DatabaseSync(join(cwd, ".omega/shop.sqlite"), { readOnly: true });
    const top = db.prepare(
      "SELECT c.name FROM orders o JOIN customers c ON c.id = o.customer_id JOIN products p ON p.id = o.product_id " +
      "WHERE o.status IN ('pending', 'shipped') GROUP BY c.id ORDER BY SUM(o.quantity * p.price_usd) DESC LIMIT 1"
    ).get() as { name: string };
    const orders = (db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number }).n;
    db.close();
    assert.ok(answer.includes(top.name), `the answer names ${top.name}`);
    assert.equal(orders, 8, "a read-only question changes nothing");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
