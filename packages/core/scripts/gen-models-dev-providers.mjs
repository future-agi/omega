#!/usr/bin/env node
/**
 * Refresh the models.dev provider snapshot that `createProviderFromModel` routes from.
 *
 * Reads https://models.dev/api.json (or a saved copy), classifies every provider with
 * `classifyModelsDevProvider` from the built @omega/core, and writes two files:
 *
 *   src/model-registry/models-dev-providers.ts         every provider: id, name, package, base URL,
 *                                                      variables, protocol (tests read only this)
 *   src/model-registry/models-dev-other-protocols.json the providers no route reaches yet, with the
 *                                                      reason, for the lanes that add other protocols
 *
 *   pnpm --filter @omega/core build
 *   node packages/core/scripts/gen-models-dev-providers.mjs [--from api.json] [--date YYYY-MM-DD] [--out dir]
 *   pnpm --filter @omega/core build && pnpm --filter @omega/core test
 *
 * Classification and routing come from the built package, so build first; a test then checks that the
 * written snapshot is exactly what the classifier produces. Only the default (no --from) touches the
 * network. `models-dev-generator.test.ts` runs this file's functions against the source modules.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MODELS_DEV_URL = "https://models.dev/api.json";
const here = path.dirname(fileURLToPath(import.meta.url));
const USAGE = "usage: gen-models-dev-providers.mjs [--from api.json] [--date YYYY-MM-DD] [--out dir]";
const VALUE_FLAGS = { "--from": "from", "--date": "date", "--out": "out" };

/** `--from` (a saved api.json), `--date` (stamped into both files, default today) and `--out` (default src/model-registry). */
export function parseArgs(argv, today = new Date().toISOString().slice(0, 10)) {
  const args = { from: undefined, date: today, out: path.join(here, "..", "src", "model-registry") };
  for (let index = 0; index < argv.length; index += 1) {
    const key = VALUE_FLAGS[argv[index]];
    if (key === undefined) throw new Error(`unknown argument: ${argv[index]}\n${USAGE}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${argv[index]} takes a value\n${USAGE}`);
    args[key] = value;
    index += 1;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) throw new Error(`--date takes YYYY-MM-DD, got ${args.date}`);
  return args;
}

/** The models.dev payload: the saved file when `from` is set, else a fetch of {@link MODELS_DEV_URL}. */
export async function readApi(from, fetchImpl = fetch) {
  if (from !== undefined) return JSON.parse(readFileSync(from, "utf8"));
  const response = await fetchImpl(MODELS_DEV_URL);
  if (!response.ok) throw new Error(`models.dev fetch failed: ${response.status} ${response.statusText}`);
  return response.json();
}

/** Classify `api` with `core` and write both files into `outDir`; returns the provider count and the route counts. */
export function writeSnapshot(core, api, date, outDir) {
  const providers = core.classifyModelsDevApi(api);
  const routes = core.modelsDevPrefixRoutes(providers);
  writeFileSync(path.join(outDir, "models-dev-providers.ts"), core.renderModelsDevProvidersModule(providers, date));
  const unrouted = routes.filter((entry) => entry.route === "none");
  writeFileSync(path.join(outDir, "models-dev-other-protocols.json"), core.renderModelsDevOtherProtocols(providers, unrouted, date));
  const counts = {};
  for (const entry of routes) counts[entry.route] = (counts[entry.route] ?? 0) + 1;
  return { providers: providers.length, counts: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

const loadBuiltCore = () => import(pathToFileURL(path.join(here, "..", "dist", "index.js")).href);

export async function main(argv, { loadCore = loadBuiltCore, fetchImpl = fetch, write = (line) => process.stdout.write(line) } = {}) {
  const args = parseArgs(argv);
  const core = await loadCore();
  const { providers, counts } = writeSnapshot(core, await readApi(args.from, fetchImpl), args.date, args.out);
  write(`models.dev ${args.date}: ${providers} providers; routes ${JSON.stringify(counts)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
