#!/usr/bin/env node
// Do the models Omega picks by itself still have a future? It reads this checkout only, with no network:
//   node scripts/release/default-models.mjs             prints a warning per finding, and exits 1 for a default that
//                                                       the bundled list does not hold and nobody accepted
//   node scripts/release/default-models.mjs --release   the same, and exits 1 for a finding that is not accepted
//
// A finding is a default whose vendor ended it, ends it within 60 days, or, while default-models.json records no
// end date for it, that models.dev marks deprecated or no longer lists. What models.dev says is bundled at the last
// `node packages/cli/scripts/gen-models-dev-snapshot.mjs` (models.dev has no end dates, so those are read on the
// vendor's page and recorded by hand). Only a release refuses the other findings (scripts/ci/publish/guard.mjs, before
// it reserves a tag): an end date coming closer never fails a pull request. A default the list does not hold does fail
// the one that adds it: the release would refuse it too, and nothing about it depends on the date.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const NOTICE_DAYS = 60;
export const RECORD = "scripts/release/default-models.json";
export const STATUS = "packages/cli/scripts/models-dev-status.json";
const REGISTRY = "packages/core/src/model-registry/builtin-providers.ts";
const OPENAI = "packages/core/src/model-registry/openai-default-models.ts";

/** Defaults named outside the registry: the file, the vendor (absent when the text has it) and how the file writes them. */
const ELSEWHERE = [
  [OPENAI, "openai", /\b(?:standard|small): "([^"]+)"/g],
  ["packages/agent-server/src/acp-server.ts", undefined, /spec: "([a-z]+:[^"]+)"/g],
  ["packages/core/src/builder.ts", undefined, /\breturn "([a-z]+:[^"]+)"/g],
  [
    "packages/core/src/speech.ts",
    "openai",
    /\boptions\.(?:transcribe|speech)Model \?\? "([^"]+)"/g,
  ],
  ["packages/core/src/openai-embedder.ts", "openai", /OPENAI_EMBEDDING_DEFAULT_MODEL = "([^"]+)"/g],
  [
    "packages/memory/src/multimodal/gateway-adapters.ts",
    "google",
    /DEFAULT_GEMINI_MULTIMODAL_MODEL = "([^"]+)"/g,
  ],
  [
    "packages/memory/src/multimodal/gateway-adapters.ts",
    "openrouter",
    /DEFAULT_OPENROUTER_MULTIMODAL_MODEL = "([^"]+)"/g,
  ],
  [
    "packages/studio/samples/support-desk/entries/house-model.ts",
    undefined,
    /\bmodel: "([a-z]+:[^"]+)"/g,
  ],
];

/** The files the check reads. */
export const FILES = [RECORD, STATUS, REGISTRY, ...new Set(ELSEWHERE.map(([file]) => file))];

/** The registry's defaults as `vendor:model`; an endpoint other than `api` goes by its own name (`vertex`, `codex`). */
export function registryDefaults(source, openai) {
  const models = [];
  let id = "";
  let provider = "";
  for (const [, key, text, constant] of source.matchAll(
    /\b(id|providerId|defaultModel): (?:"([^"]+)"|OPENAI_DEFAULT_MODELS\.(\w+))/g,
  )) {
    if (key === "id") [id, provider] = [text, ""];
    else if (key === "providerId") provider = text;
    else models.push(`${provider && id === "api" ? provider : id}:${text ?? openai[constant]}`);
  }
  return models;
}

/** Every default model of the checkout at `root`, as `vendor:model`, with the files that name it. */
export function defaultModels(root) {
  const read = (file) => readFileSync(join(root, file), "utf8");
  const openai = Object.fromEntries(
    [...read(OPENAI).matchAll(/\b(standard|small): "([^"]+)"/g)].map(([, name, model]) => [
      name,
      model,
    ]),
  );
  const found = new Map();
  const add = (model, file) => found.set(model, (found.get(model) ?? new Set()).add(file));
  for (const model of registryDefaults(read(REGISTRY), openai)) add(model, REGISTRY);
  for (const [file, vendor, pattern] of ELSEWHERE) {
    const matches = [...read(file).matchAll(pattern)];
    if (matches.length === 0)
      throw new Error(
        `${file} no longer names a default model as ${pattern}; correct ELSEWHERE in scripts/release/default-models.mjs`,
      );
    for (const [, model] of matches)
      add((vendor ? `${vendor}:${model}` : model).replace(/^gemini:/, "google:"), file);
  }
  return new Map([...found].map(([model, files]) => [model, [...files]]));
}

/**
 * What is wrong with `models` on `today` (YYYY-MM-DD): one entry each, `accepted` while its exception runs, `unlisted`
 * for a model the bundled list does not hold and that has no exception, whatever its date. Pure.
 */
export function findings({ models, record, status, today }) {
  const day = (date) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
  const out = [];
  for (const [model, files] of models) {
    const end = record.ends[model];
    const left = end === undefined ? undefined : day(end.date) - day(today);
    let problem;
    let unlisted = false;
    if (left !== undefined) {
      if (left > NOTICE_DAYS) continue;
      problem =
        left <= 0
          ? `ended on ${end.date}`
          : `ends on ${end.date}, in ${left} day${left === 1 ? "" : "s"}`;
      problem += ` (${end.source})`;
    } else {
      const [vendor, ...id] = model.split(":");
      const lists = status.vendors[vendor];
      if (lists === undefined || lists.offered.includes(id.join(":"))) continue;
      unlisted = !lists.deprecated.includes(id.join(":"));
      const says = unlisted ? "is not listed" : "is marked deprecated";
      problem = `${says} on models.dev (read ${status.readOn}) and has no end date in ${RECORD}`;
    }
    const exception = record.accepted[model];
    const accepted = exception !== undefined && today <= exception.until;
    const note =
      exception === undefined
        ? ""
        : accepted
          ? `; accepted until ${exception.until}: ${exception.reason}`
          : `; accepted only until ${exception.until}`;
    out.push({
      model,
      accepted,
      unlisted: unlisted && exception === undefined,
      text: `the default model ${model} ${problem}, named in ${files.join(", ")}${note}`,
    });
  }
  return out;
}

/** The findings of the checkout at `root`; none when it has no record (another repository's fixture). */
export function checkDefaultModels(root, today = new Date().toISOString().slice(0, 10)) {
  if (!existsSync(join(root, RECORD))) return [];
  const json = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
  return findings({
    models: defaultModels(root),
    record: json(RECORD),
    status: json(STATUS),
    today,
  });
}

const wayOut = (item) =>
  `${item.text}: ${item.unlisted ? "if the model is newer than the list, renew the list with `node packages/cli/scripts/gen-models-dev-snapshot.mjs`; else " : ""}name a model its vendor still offers, or accept it with a reason and a date under "accepted" in ${RECORD}`;

/** The findings a release refuses, each with the way out. */
export function releaseRefusals(found) {
  return found.filter((item) => !item.accepted).map(wayOut);
}

/** The findings a pull request refuses, on any day: the defaults the bundled list does not hold. */
export function pullRequestRefusals(found) {
  return found.filter((item) => item.unlisted).map(wayOut);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = checkDefaultModels(resolve(fileURLToPath(import.meta.url), "..", "..", ".."));
  const release = process.argv.includes("--release");
  const refused = release ? releaseRefusals(found) : pullRequestRefusals(found);
  const warnings = found.filter((item) => (release ? item.accepted : !item.unlisted));
  for (const item of warnings) console.log(`::warning::${item.text}`);
  for (const text of refused) console.log(`::error::${text}`);
  if (found.length === 0) console.log("default models: none has ended or ends soon");
  if (refused.length > 0) process.exitCode = 1;
}
