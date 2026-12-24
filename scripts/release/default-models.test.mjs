// The default model check: node --test scripts/release/default-models.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkDefaultModels,
  defaultModels,
  findings,
  pullRequestRefusals,
  RECORD,
  registryDefaults,
  releaseRefusals,
} from "./default-models.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const status = {
  readOn: "2026-01-01",
  vendors: { acme: { offered: ["new"], deprecated: ["old"] } },
};
const at = (today, model, record = {}) =>
  findings({
    models: new Map([[model, ["a.ts"]]]),
    record: { ends: {}, accepted: {}, ...record },
    status,
    today,
  });
const ends = { "acme:one": { date: "2026-06-30", source: "https://acme.example/models" } };

test("a default is reported from 60 days before its end date, and after it", () => {
  assert.deepEqual(at("2026-04-30", "acme:one", { ends }), []);
  assert.match(
    at("2026-05-01", "acme:one", { ends })[0].text,
    /acme:one ends on 2026-06-30, in 60 days \(https:\/\/acme\.example\/models\), named in a\.ts$/,
  );
  assert.match(at("2026-06-29", "acme:one", { ends })[0].text, /in 1 day /);
  assert.match(at("2026-07-01", "acme:one", { ends })[0].text, /acme:one ended on 2026-06-30/);
});

test("a deprecated or missing model counts only while no end date is recorded", () => {
  assert.match(
    at("2026-01-01", "acme:old")[0].text,
    /marked deprecated on models\.dev \(read 2026-01-01\)/,
  );
  assert.deepEqual(
    at("2026-01-01", "acme:old", { ends: { "acme:old": { date: "2027-01-01", source: "x" } } }),
    [],
  );
  assert.match(at("2026-01-01", "acme:gone")[0].text, /acme:gone is not listed on models\.dev/);
  assert.deepEqual(at("2026-01-01", "acme:new"), []);
  assert.deepEqual(at("2026-01-01", "unmapped:x"), []);
});

test("a release refuses a finding unless it is accepted for today", () => {
  const accepted = { "acme:one": { until: "2026-06-10", reason: "being replaced" } };
  assert.equal(releaseRefusals(at("2026-06-01", "acme:one", { ends })).length, 1);
  assert.deepEqual(releaseRefusals(at("2026-06-10", "acme:one", { ends, accepted })), []);
  assert.match(
    at("2026-06-10", "acme:one", { ends, accepted })[0].text,
    /accepted until 2026-06-10: being replaced$/,
  );
  assert.match(
    releaseRefusals(at("2026-06-11", "acme:one", { ends, accepted }))[0],
    /accepted only until 2026-06-10: name a model/,
  );
});

test("a pull request refuses only a default the bundled list does not hold, on any day", () => {
  const unlisted = at("2026-01-01", "acme:newest");
  assert.match(
    pullRequestRefusals(unlisted)[0],
    /acme:newest is not listed .*renew the list with `node packages\/cli\/scripts\/gen-models-dev-snapshot\.mjs`/,
  );
  assert.deepEqual(pullRequestRefusals(unlisted), releaseRefusals(unlisted));
  assert.deepEqual(pullRequestRefusals(at("2026-01-01", "acme:old")), []);
  assert.deepEqual(pullRequestRefusals(at("2026-07-01", "acme:one", { ends })), []);
  // An exception that ran out refuses the release, and no pull request that has nothing to do with it.
  const accepted = { "acme:newest": { until: "2026-01-01", reason: "a test" } };
  const ranOut = at("2026-01-02", "acme:newest", { accepted });
  assert.deepEqual(pullRequestRefusals(ranOut), []);
  assert.equal(releaseRefusals(ranOut).length, 1);
});

test("the registry's rows are read with their own names", () => {
  const source =
    '{ id: "acme", defaultModel: "one" }, { id: "api", providerId: "openai", defaultModel: OPENAI_DEFAULT_MODELS.standard }, { id: "vertex", providerId: "google", defaultModel: "g" }';
  assert.deepEqual(registryDefaults(source, { standard: "two" }), [
    "acme:one",
    "openai:two",
    "vertex:g",
  ]);
});

test("this checkout's defaults are found, and its record is well formed", () => {
  const models = defaultModels(ROOT);
  for (const vendor of ["anthropic", "openai", "google", "vertex", "deepseek", "openrouter"])
    assert.ok(
      [...models.keys()].some((model) => model.startsWith(`${vendor}:`)),
      vendor,
    );
  const record = JSON.parse(readFileSync(join(ROOT, RECORD), "utf8"));
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  for (const [model, end] of Object.entries(record.ends))
    assert.ok(DATE.test(end.date) && end.source, model);
  for (const [model, exception] of Object.entries(record.accepted))
    assert.ok(DATE.test(exception.until) && exception.reason, model);
});

test("the command warns and passes; a checkout without a record is not checked", () => {
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/release/default-models.mjs")], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /::error::/);
  const empty = mkdtempSync(join(tmpdir(), "omega-default-models-"));
  try {
    assert.deepEqual(checkDefaultModels(empty), []);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
