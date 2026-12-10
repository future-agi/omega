import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, assertSilent, assertWarnsThenBlocks } from "./_fixture-a4.mjs";
import { lineClaims } from "./generated-claims.mjs";
import { CLAIMS_FILE } from "../generators/claims.mjs";

// The claims generator's own tests are scripts/docs/generators/claims.test.mjs.
const PAGE = "docs/public-docs/how-to/counts.md";

const CLAIMS = { [CLAIMS_FILE]: JSON.stringify({ claims: { "memory-backends": { value: "30", noun: "backends" }, "node-tested": { value: "22" } } }) };

test("generated-claims: counts and versions inside tokens that match claims.json pass (clean)", (t) => {
  const root = a4Tree(t, {
    ...CLAIMS,
    [PAGE]: [
      "# Counts",
      "",
      "Omega ships <!-- n: memory-backends -->30<!-- /n --> memory backends and is tested on Node <!-- n: node-tested -->22<!-- /n -->.",
      "",
      "Code, link targets and comments are not prose: `30 backends`, [the list](../index.md#30-backends), and <!-- 30 backends -->.",
      "",
      "```text",
      "30 backends",
      "```",
      ""
    ].join("\n")
  });
  assertSilent(root, "generated-claims");
});

test("generated-claims: typed counts and versions, unknown keys and stale tokens warn, and fail --release (known positive)", (t) => {
  const root = a4Tree(t, {
    ...CLAIMS,
    [PAGE]: [
      "# Counts",
      "",
      "All 30 memory backends, 19 MCP catalog servers and 1,000 integrations; needs Node.js 22.13 and pnpm 10.12.1.",
      "",
      "There are <!-- n: memory-backends -->29<!-- /n --> backends and <!-- n: providers -->9<!-- /n --> providers.",
      ""
    ].join("\n")
  });
  const found = assertWarnsThenBlocks(root, "generated-claims");
  assert.deepEqual(found, [
    [PAGE, "claim-mismatch", "memory-backends"],
    [PAGE, "claim-unknown-key", "providers"],
    [PAGE, "claim-untokenized", "backends:30"],
    [PAGE, "claim-untokenized", "integrations:1000"],
    [PAGE, "claim-untokenized", "node:22.13"],
    [PAGE, "claim-untokenized", "pnpm:10.12.1"],
    [PAGE, "claim-untokenized", "servers:19"]
  ]);
});

test("generated-claims: tokens are read before comments are stripped, so a token never leaves a bare number", () => {
  assert.deepEqual(lineClaims("Ships <!-- n: memory-backends -->30<!-- /n --> backends."), { tokens: [{ key: "memory-backends", text: "30" }], untokenized: [] });
  assert.deepEqual(
    lineClaims("See section 16 pages, #12 recipes, 2 of the models and @omega/core@0.0.1.").untokenized.map((claim) => claim.key),
    ["pages:16", "models:2", "@omega/core:0.0.1"]
  );
});
