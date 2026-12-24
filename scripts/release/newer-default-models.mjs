#!/usr/bin/env node
// Does a vendor offer a newer model of the line a built-in default is in? It reads this checkout only, no network:
//   node packages/cli/scripts/gen-models-dev-snapshot.mjs   refreshes the bundled models.dev list first
//   node scripts/release/newer-default-models.mjs           one warning per default that is behind; exits 0
//
// Two models are of one line when their ids differ only in the version number: gpt-6.2-sol and gpt-6.3-sol,
// claude-opus-5-5 and claude-opus-5-6. A preview or special edition has another name, so it is another line. The check
// can not see that a vendor renamed a line (gpt-4o became gpt-6.2-sol); the last output line names what it did not
// compare. Whether to move a default stays a person's decision: compare price, tools and retirement date first.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = "packages/core/src/model-registry/builtin-providers.ts";
/** The OpenAI defaults, when the registry names them by constant. */
const OPENAI = "packages/core/src/model-registry/openai-default-models.ts";
const CATALOG = "packages/cli/src/connect/models-dev-snapshot.ts";
/** Endpoints named otherwise than the vendor whose list has their models. */
const LISTED_AS = { vertex: "google" };

/** Defaults kept behind on purpose: the newest version looked at, and why. A newer one than that is reported again. */
export const HELD = {
  "xai:grok-4.3": {
    seen: "grok-4.7",
    why: "Grok 4.5 and later cost $2/$6 per million tokens, Grok 4.3 $1.25/$2.50",
  },
  "vertex:gemini-3.5-flash": {
    seen: "gemini-3.8-flash",
    why: "one name for all Vertex defaults; they move together",
  },
};

/** An id as its line and version, or undefined when the name has no version. `120b` is a size; `-20251101` a date. */
export function lineOf(id) {
  const name = id.toLowerCase().replace(/-(?:\d{4}|\d{8})$/, "");
  const found = /(?<![\d.])\d{1,2}(?:[.p-]\d{1,2})*(?![\d.]|b\b)/.exec(name);
  if (!found) return undefined;
  return {
    line: `${name.slice(0, found.index)}#${name.slice(found.index + found[0].length)}`,
    version: found[0].split(/[.p-]/).map(Number),
  };
}

const newerThan = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1)
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

/** The newest id in `ids` of the line `id` is in, when it is newer than `id`. */
export function newerInLine(id, ids) {
  const own = lineOf(id);
  if (!own) return undefined;
  let best = { id: undefined, version: own.version };
  for (const candidate of ids) {
    const other = lineOf(candidate);
    if (other?.line === own.line && newerThan(other.version, best.version))
      best = { id: candidate, version: other.version };
  }
  return best.id;
}

/** The registry's defaults as [vendor, model]; an endpoint other than `api` goes by its own name (`vertex`, `codex`). */
export function registryDefaults(source, constants = {}) {
  const defaults = [];
  let id = "";
  let provider = "";
  for (const [, key, text, constant] of source.matchAll(
    /\b(id|providerId|defaultModel): (?:"([^"]+)"|OPENAI_DEFAULT_MODELS\.(\w+))/g,
  )) {
    if (key === "id") [id, provider] = [text, ""];
    else if (key === "providerId") provider = text;
    else defaults.push([provider && id === "api" ? provider : id, text ?? constants[constant]]);
  }
  return defaults;
}

/** One warning per default that is behind, and the defaults nothing could be said about. Pure. */
export function compareDefaults(defaults, catalog, held = HELD) {
  const warnings = [];
  const notCompared = [];
  for (const [vendor, model] of defaults) {
    const list = catalog[LISTED_AS[vendor] ?? vendor];
    if (!list || !lineOf(model)) {
      notCompared.push(`${vendor}:${model}`);
      continue;
    }
    const newer = newerInLine(model, list.models);
    if (!newer) continue;
    const exception = held[`${vendor}:${model}`];
    if (exception && !newerInLine(exception.seen, list.models)) continue;
    const price = (id) => (list.rates[id] ? `$${list.rates[id].join("/$")}` : "no price listed");
    warnings.push(
      `the default model ${vendor}:${model} (${price(model)}) has a newer one in its line: ${newer} (${price(newer)}) per million tokens`,
    );
  }
  return { warnings, notCompared };
}

/** The comparison for the checkout at `root`; undefined when it has no registry or list (another repository's fixture). */
export function checkNewerDefaults(root) {
  if (![REGISTRY, CATALOG].every((file) => existsSync(join(root, file)))) return undefined;
  const text = readFileSync(join(root, CATALOG), "utf8");
  const json = /MODELS_DEV_SNAPSHOT: [^=]*= (\{.*\});/.exec(text)?.[1];
  const openai = existsSync(join(root, OPENAI)) ? readFileSync(join(root, OPENAI), "utf8") : "";
  const constants = Object.fromEntries(
    [...openai.matchAll(/^ {2}(\w+): "([^"]+)"/gm)].map(([, name, model]) => [name, model]),
  );
  const defaults = registryDefaults(readFileSync(join(root, REGISTRY), "utf8"), constants);
  if (!json || defaults.length === 0)
    throw new Error(
      `${json ? REGISTRY : CATALOG} is written another way now; correct scripts/release/newer-default-models.mjs`,
    );
  return {
    ...compareDefaults(defaults, JSON.parse(json)),
    readOn: /GENERATED_AT = "([^"]+)"/.exec(text)?.[1],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { warnings, notCompared, readOn } = checkNewerDefaults(
    resolve(fileURLToPath(import.meta.url), "..", "..", ".."),
  );
  for (const text of warnings) console.log(`::warning::${text}`);
  if (warnings.length === 0)
    console.log(`default models: none has a newer one in its line (models.dev list of ${readOn})`);
  console.log(
    `not compared (no bundled list, or no version in the name): ${notCompared.join(", ")}`,
  );
}
