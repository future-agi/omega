import assert from "node:assert/strict";
import test from "node:test";
import { assertClean, check, found, tree } from "./_fixture.mjs";

const SLUGS = "docs/public-docs/site/published-slugs.json";
const MODULE = "docs/public-docs/site/redirects.mjs";

test("redirects: the clean fixture passes (every published slug builds or redirects)", (t) => {
  assertClean(t, "redirects");
});

test("redirects: a published slug that neither builds nor redirects fails (known positive)", (t) => {
  const root = tree(t, { [SLUGS]: JSON.stringify(["index", "how-to/retry", "how-to/old-retry", "guides/gone"]) });
  assert.deepEqual(found(check(root, ["--only", "redirects"]), "redirects"), [[SLUGS, "published-slug-lost", "guides/gone"]]);
});

test("redirects: a redirect to a landing page fails unless the old slug was a landing page", (t) => {
  const root = tree(t, {
    [SLUGS]: JSON.stringify(["index", "how-to/retry", "how-to/old-retry", { slug: "overview", type: "landing" }, "cookbook/01-demo"]),
    [MODULE]: 'export const REDIRECTS = {\n  "how-to/old-retry": "index",\n  "overview": "index"\n};\n'
  });
  assert.deepEqual(found(check(root, ["--only", "redirects"]), "redirects"), [[MODULE, "redirect-to-landing", "how-to/old-retry -> index"]]);
});

test("redirects: without published-slugs.json the check is skipped with a note; --release fails", (t) => {
  const root = tree(t, { [SLUGS]: null });
  const development = check(root, ["--only", "redirects"]);
  assert.equal(development.status, 0);
  assert.ok(development.json.gates.notes.some((note) => /published-slugs\.json does not exist yet/.test(note)));
  const release = check(root, ["--only", "redirects", "--release"]);
  assert.deepEqual(found(release, "redirects"), [[SLUGS, "redirects-unreadable", "missing"]]);
});

test("redirects: an unreadable slug list or redirect module is a violation, not a skip", (t) => {
  assert.deepEqual(found(check(tree(t, { [SLUGS]: "{not json" }), ["--only", "redirects"]), "redirects"), [[SLUGS, "redirects-unreadable", "unreadable"]]);
  assert.deepEqual(found(check(tree(t, { [MODULE]: "export const REDIRECTS = [" }), ["--only", "redirects"]), "redirects"), [[MODULE, "redirects-unreadable", "unreadable"]]);
});
