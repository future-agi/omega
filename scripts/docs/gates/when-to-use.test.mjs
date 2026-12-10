import assert from "node:assert/strict";
import test from "node:test";
import { assertClean, check, found, tree, warned } from "./_fixture.mjs";
import { SEVERITY } from "./when-to-use.mjs";

const PAGE = "docs/public-docs/integrations/memory/redis.md";

function page({ type = "integration", status = "ready", when = 3, whenNot = 2, before = [], between = [], link = true } = {}) {
  const item = (name, index) => `- **${name} ${index + 1}.** A situation.${link ? ` See [the example](../../how-to/retry.md).` : ""}`;
  return [
    "# Redis",
    `<!-- page: type=${type} status=${status} -->`,
    "",
    "Keep memory in Redis.",
    "",
    ...before.flatMap((heading) => [`## ${heading}`, "", "Text.", ""]),
    ...(when === null ? [] : ["## When to use", "", ...Array.from({ length: when }, (_, index) => item("Use", index)), ""]),
    ...between.flatMap((heading) => [`## ${heading}`, "", "Text.", ""]),
    ...(whenNot === null ? [] : ["## When not to use", "", ...Array.from({ length: whenNot }, (_, index) => item("Skip", index)), ""]),
    "## Run it",
    "",
    "Text.",
    ""
  ].join("\n");
}

/** Findings of this gate, from violations or warnings, whichever SEVERITY sends them to. */
const all = (result) => [...found(result, "when-to-use"), ...warned(result, "when-to-use")];
const codes = (result) => all(result).map(([file, code]) => [file, code]);

test("when-to-use: the clean fixture passes, and a page with both sections in shape has no finding", (t) => {
  assertClean(t, "when-to-use");
  const result = check(tree(t, { [PAGE]: page() }), ["--only", "when-to-use"]);
  assert.deepEqual(codes(result), []);
});

test("when-to-use: missing sections are violations now that SEVERITY is error (known positive)", (t) => {
  assert.equal(SEVERITY, "error", "every component and integration page has the sections; keep this an error");
  const result = check(tree(t, { [PAGE]: page({ when: null, whenNot: null }), "docs/public-docs/components/tools.md": page({ type: "core-component", whenNot: null }) }), ["--only", "when-to-use"]);
  assert.equal(result.status, 1, "a missing section fails the check");
  assert.deepEqual(warned(result, "when-to-use"), []);
  assert.deepEqual(codes(result), [
    ["docs/public-docs/components/tools.md", "when-not-to-use-missing"],
    [PAGE, "when-not-to-use-missing"],
    [PAGE, "when-to-use-missing"]
  ]);
  assert.equal(check(tree(t, { [PAGE]: page({ when: null }) }), ["--only", "when-to-use", "--release"]).status, 1, "--release fails too");
});

test("when-to-use: order, position, bullet counts and links are checked", (t) => {
  const order = check(tree(t, { [PAGE]: page({ between: ["Install"] }) }), ["--only", "when-to-use"]);
  assert.deepEqual(codes(order), [[PAGE, "when-to-use-order"]]);
  const late = check(tree(t, { [PAGE]: page({ before: ["One", "Two", "Three"] }) }), ["--only", "when-to-use"]);
  assert.deepEqual(codes(late), [[PAGE, "when-to-use-order"]]);
  const counts = check(tree(t, { [PAGE]: page({ when: 2, whenNot: 6 }) }), ["--only", "when-to-use"]);
  assert.deepEqual(all(counts).map(([, code, key]) => [code, key]), [
    ["when-to-use-shape", "When to use: count"],
    ["when-to-use-shape", "When not to use: count"]
  ]);
  const links = check(tree(t, { [PAGE]: page({ link: false }) }), ["--only", "when-to-use"]);
  assert.equal(codes(links).length, 5, "each of the 3 + 2 bullets lacks a link");
});

test("when-to-use: other page types, stubs and v1 pages without metadata are not checked", (t) => {
  const result = check(
    tree(t, {
      "docs/public-docs/integrations/index.md": page({ type: "landing", when: null, whenNot: null }),
      [PAGE]: page({ status: "stub", when: null, whenNot: null }),
      "docs/public-docs/components/old.md": "# Old\n\nNo metadata.\n"
    }),
    ["--only", "when-to-use"]
  );
  assert.deepEqual(codes(result), []);
});
