/**
 * Snippet provenance markers (include, verified-by): checked, and captioned under their fence.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build, FENCE, makeFixture, read, REPO } from "./_fixture.mjs";

test("a snippet include marker must name an existing file and line range", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/cookbook/02-two.md": [
      "# Two",
      "",
      "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L40 -->",
      `${FENCE}js`,
      "const two = 2;",
      FENCE,
      "",
      "<!-- include: examples/cookbook/02-two/index.mjs -->",
      `${FENCE}js`,
      "missing();",
      FENCE
    ].join("\n")
  });
  const result = await build(fixture);
  assert.deepEqual(
    result.problems.map((problem) => `${problem.href} (${problem.reason})`),
    [
      "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L40 --> (line 40 is past the end of examples/cookbook/01-hello/index.mjs (3 lines))",
      "<!-- include: examples/cookbook/02-two/index.mjs --> (no such file)"
    ]
  );
});

test("stacked snippet markers each get a caption, and a bad one fails even when another follows it", async (t) => {
  const stacked = (includeTarget) =>
    [
      "# Two",
      "",
      `<!-- include: ${includeTarget} -->`,
      "<!-- verified-by: examples/cookbook/01-hello/index.test.mjs -->",
      `${FENCE}js`,
      "const one = 1;",
      FENCE,
      "",
      "<!-- include: examples/cookbook/01-hello/gone-but-no-fence.mjs -->",
      "",
      "A marker with no fence under it is still checked."
    ].join("\n");
  const bad = await build(await makeFixture(t, { "docs/public-docs/cookbook/02-two.md": stacked("examples/cookbook/02-two/gone.mjs#L1-L1") }));
  assert.deepEqual(
    bad.problems.map((problem) => `${problem.href} (${problem.reason})`),
    [
      "<!-- include: examples/cookbook/02-two/gone.mjs#L1-L1 --> (no such file)",
      "<!-- include: examples/cookbook/01-hello/gone-but-no-fence.mjs --> (no such file)"
    ]
  );

  const fixture = await makeFixture(t, {
    "docs/public-docs/cookbook/02-two.md": stacked("examples/cookbook/01-hello/index.mjs#L1-L1").split("\n").slice(0, 7).join("\n")
  });
  const good = await build(fixture);
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  const html = await read(fixture, "cookbook/02-two");
  assert.deepEqual(
    [...html.matchAll(/class="code-source">([^:]+): <a href="([^"]+)"/g)].map((match) => `${match[1]} ${match[2]}`),
    [`Source ${REPO}/blob/dev/examples/cookbook/01-hello/index.mjs#L1-L1`, `Verified by ${REPO}/blob/dev/examples/cookbook/01-hello/index.test.mjs`]
  );
});

test("an include range is #L<start>-L<end>, as scripts/check-public-docs.mjs reads it", async (t) => {
  const result = await build(
    await makeFixture(t, {
      "docs/public-docs/cookbook/02-two.md": ["# Two", "", "<!-- include: examples/cookbook/01-hello/index.mjs#L2 -->", `${FENCE}js`, "const two = 2;", FENCE].join("\n")
    })
  );
  assert.deepEqual(result.problems.map((problem) => problem.reason), ["range must look like #L<start>-L<end>"]);
});
