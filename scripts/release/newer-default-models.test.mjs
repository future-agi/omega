// The newer-model check: node --test scripts/release/newer-default-models.test.mjs
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkNewerDefaults,
  compareDefaults,
  newerInLine,
  registryDefaults,
} from "./newer-default-models.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");

test("the newest version of the same line is found, however the vendor writes versions", () => {
  assert.equal(
    newerInLine("gpt-6.2-sol", ["gpt-6.1-sol", "gpt-6.3-astra", "gpt-6.10-sol", "gpt-6.3-sol"]),
    "gpt-6.10-sol",
  );
  assert.equal(
    newerInLine("claude-opus-5-5", ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-6"]),
    "claude-opus-5-6",
  );
  assert.equal(
    newerInLine("accounts/x/models/glm-5p3-flash", ["accounts/x/models/glm-5p4-flash"]),
    "accounts/x/models/glm-5p4-flash",
  );
});

test("a special edition, a preview, a dated copy and a size are not a newer version", () => {
  assert.equal(
    newerInLine("gpt-6.2-sol", ["gpt-6.3-sol-healthcare", "gpt-6.3-sol-preview"]),
    undefined,
  );
  assert.equal(newerInLine("claude-opus-5-5", ["claude-opus-5-5-20261130"]), undefined);
  assert.equal(newerInLine("openai/gpt-oss-120b", ["openai/gpt-oss-240b"]), undefined);
});

test("a default that is behind is reported with both prices, until it is held back at that version", () => {
  const defaults = [
    ["acme", "bolt-1.0"],
    ["other", "x-1"],
    ["acme", "bolt-latest"],
  ];
  const list = (...models) => ({
    acme: { models, rates: { "bolt-1.0": [1, 2], "bolt-1.1": [3, 4] } },
  });
  const { warnings, notCompared } = compareDefaults(defaults, list("bolt-1.0", "bolt-1.1"), {});
  assert.deepEqual(warnings, [
    "the default model acme:bolt-1.0 ($1/$2) has a newer one in its line: bolt-1.1 ($3/$4) per million tokens",
  ]);
  assert.deepEqual(notCompared, ["other:x-1", "acme:bolt-latest"]);
  const held = { "acme:bolt-1.0": { seen: "bolt-1.1", why: "a test" } };
  assert.deepEqual(compareDefaults(defaults, list("bolt-1.0", "bolt-1.1"), held).warnings, []);
  assert.equal(
    compareDefaults(defaults, list("bolt-1.0", "bolt-1.1", "bolt-1.2"), held).warnings.length,
    1,
  );
});

test("this checkout can be read, and another repository's fixture is not checked", () => {
  assert.deepEqual(
    registryDefaults(
      '{ id: "acme", defaultModel: "one" }, { id: "api", providerId: "openai", defaultModel: OPENAI_DEFAULT_MODELS.standard }',
      { standard: "two" },
    ),
    [
      ["acme", "one"],
      ["openai", "two"],
    ],
  );
  const { notCompared, warnings } = checkNewerDefaults(ROOT);
  assert.ok(Array.isArray(warnings));
  assert.ok(notCompared.length > 0 && notCompared.every((text) => !text.includes("undefined")));
  assert.equal(checkNewerDefaults(tmpdir()), undefined);
});
