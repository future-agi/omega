// list filters are exact matches on the stored fields; search filters narrow what recall may return.
// -q and a bare first argument are the query; --limit caps the rows; --scopes takes a comma list,
// and every tenant scope it names needs its id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./filters.ts";

const rows = (stdout: string) => stdout.trim().split("\n").filter((line) => /^(mem_|\d)/.test(line));

test("list and search filters", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs } = await main();
  const shown = runs.slice(3);
  assert.ok(shown.every((run) => run.status === 0));
  const [kind, kinds, user, tag, limited, positional, scopes, tagAndKind] = shown;

  assert.equal(rows(kind!.stdout).length, 1);
  assert.match(kind!.stdout, /procedural Deploys need/);
  assert.equal(rows(kinds!.stdout).length, 2, "--kinds takes a comma list");
  assert.match(user!.stdout, /user\/preference Wants metric units/);
  assert.equal(rows(tag!.stdout).length, 2);
  assert.equal(rows(limited!.stdout).length, 1, "--limit 1");
  assert.match(positional!.stdout, /Deploys to production/, "a bare first argument is the query");
  assert.equal(rows(positional!.stdout).length, 1, "--kind semantic");
  assert.equal(rows(scopes!.stdout).length, 3, "workspace and user records in one query");
  assert.equal(rows(tagAndKind!.stdout).length, 1);
});
