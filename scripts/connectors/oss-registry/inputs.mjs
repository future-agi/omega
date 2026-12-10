/**
 * @module connectors/oss-registry/inputs
 *
 * Reads the pinned copies of the shared connector catalog that the OSS registry is generated from,
 * and refuses anything that is not exactly what was pinned.
 *
 * A slot is one generation of the gateway's `dist/`: `bundle/<slot>/catalog.json` (the bundle,
 * `connector-catalog-bundle/v1`) and `bundle/<slot>/oss-registry.json` (its OSS emit,
 * `connector-oss-registry/v1`, the public subset OSS takes). `pins.json` records, per file, where it
 * was copied from, the bundle version and sha256 it belongs to, and the file's own sha256.
 *
 * Checks, all fail-closed:
 *   - each file's sha256 equals its pin (a hand edit or a partial copy fails);
 *   - the bundle's sha256 recomputes from its records (the algorithm in the gateway's dist README);
 *   - the emit names the same bundle version and sha256 as the bundle;
 *   - no registry name outside REGISTRY_NAMESPACE;
 *   - the emit's servers have only the McpCatalogServer keys, valid ids, and http URLs with no
 *     variables.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRegistryNames } from "./namespace.mjs";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
export const PINS_FILE = path.join(HERE, "pins.json");
export const PINS_SCHEMA = "omega-connector-catalog-pins/v1";
export const CATALOG_BUNDLE_SCHEMA = "connector-catalog-bundle/v1";
export const OSS_SCHEMA = "connector-oss-registry/v1";
export const SLOT_FILES = Object.freeze(["catalog.json", "oss-registry.json"]);

const SERVER_KEYS = new Set(["id", "name", "description", "transport", "command", "args", "url", "trusted", "auth", "hosted", "tags"]);
const OSS_ID = /^[a-z][a-z0-9-]{1,39}$/;
const AUTH = new Set(["oauth", "api_key", "none"]);

/** SHA-256 of `text` (utf8), lowercase hex. */
export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const sortKeys = (value) =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
      : value;

/** The bundle's sha256, recomputed from its records (gateway dist README, "The bundle's sha256"). */
export function bundleSha256(bundle) {
  return sha256(JSON.stringify(sortKeys({ apps: bundle.apps, providers: bundle.providers, platforms: bundle.platforms })));
}

/** Read and parse pins.json. */
export function readPins(file = PINS_FILE) {
  const pins = JSON.parse(readFileSync(file, "utf8"));
  if (pins.schema !== PINS_SCHEMA) throw new Error(`${path.basename(file)}: schema is ${pins.schema}, not ${PINS_SCHEMA}`);
  return pins;
}

/** The pin of `slot`/`file`, or a thrown error naming what is missing. */
export function pinFor(pins, slot, file) {
  const pin = pins.files.find((entry) => entry.path === `bundle/${slot}/${file}`);
  if (pin === undefined) throw new Error(`pins.json has no pin for bundle/${slot}/${file}`);
  return pin;
}

/** Validate one emitted server; returns the list of problems (empty when it is fine). */
export function serverProblems(server) {
  const problems = [];
  const where = `server ${JSON.stringify(server?.id)}`;
  for (const key of Object.keys(server ?? {})) {
    if (!SERVER_KEYS.has(key)) problems.push(`${where}: unknown key ${key}; the emit format changed, update the generator`);
  }
  if (typeof server?.id !== "string" || !OSS_ID.test(server.id)) problems.push(`${where}: id is not ^[a-z][a-z0-9-]{1,39}$`);
  if (typeof server?.name !== "string" || server.name === "") problems.push(`${where}: no name`);
  if (typeof server?.description !== "string") problems.push(`${where}: no description`);
  if (server?.transport === "stdio") {
    if (typeof server.command !== "string" || server.command === "") problems.push(`${where}: stdio without a command`);
    if (!Array.isArray(server.args)) problems.push(`${where}: stdio without args`);
    if ("url" in server || "auth" in server) problems.push(`${where}: stdio with url or auth`);
  } else if (server?.transport === "http") {
    if (typeof server.url !== "string" || !server.url.startsWith("https://")) problems.push(`${where}: http without an https url`);
    else if (server.url.includes("{")) problems.push(`${where}: url has variables; OSS needs a fixed URL`);
    if (!AUTH.has(server.auth)) problems.push(`${where}: auth is not oauth, api_key or none`);
    if ("command" in server || "args" in server) problems.push(`${where}: http with command or args`);
  } else {
    problems.push(`${where}: transport is not stdio or http`);
  }
  if (typeof server?.trusted !== "boolean" || typeof server?.hosted !== "boolean") problems.push(`${where}: trusted and hosted must be booleans`);
  if (!Array.isArray(server?.tags) || server.tags.some((tag) => typeof tag !== "string")) problems.push(`${where}: tags must be strings`);
  return problems;
}

/**
 * Read slot `slot` from `dir` (default: this module's bundle/ directory) and check it against
 * `pins`. Returns `{ slot, version, bundleSha256, catalog, registry }`.
 */
export function readSlot(slot, { pins = readPins(), dir = path.join(HERE, "bundle") } = {}) {
  const texts = {};
  for (const file of SLOT_FILES) {
    const text = readFileSync(path.join(dir, slot, file), "utf8");
    const pin = pinFor(pins, slot, file);
    const actual = sha256(text);
    if (actual !== pin.sha256) {
      throw new Error(`bundle/${slot}/${file}: sha256 ${actual} differs from its pin ${pin.sha256}; copy it again with take-bundle.mjs`);
    }
    texts[file] = text;
  }
  const catalog = JSON.parse(texts["catalog.json"]);
  const registry = JSON.parse(texts["oss-registry.json"]);
  const label = (file) => `bundle/${slot}/${file}`;
  if (catalog.schema !== CATALOG_BUNDLE_SCHEMA) throw new Error(`${label("catalog.json")}: schema ${catalog.schema}, not ${CATALOG_BUNDLE_SCHEMA}`);
  if (registry.schema !== OSS_SCHEMA) throw new Error(`${label("oss-registry.json")}: schema ${registry.schema}, not ${OSS_SCHEMA}`);
  const recomputed = bundleSha256(catalog);
  if (recomputed !== catalog.sha256) throw new Error(`${label("catalog.json")}: records hash to ${recomputed}, not the stated ${catalog.sha256}`);
  if (registry.bundle?.version !== catalog.version || registry.bundle?.sha256 !== catalog.sha256) {
    throw new Error(`${label("oss-registry.json")}: written from bundle ${registry.bundle?.version}/${registry.bundle?.sha256}, not ${catalog.version}/${catalog.sha256}`);
  }
  for (const file of SLOT_FILES) {
    const pin = pinFor(pins, slot, file);
    if (pin.version !== catalog.version || pin.bundleSha256 !== catalog.sha256) {
      throw new Error(`pins.json: bundle/${slot}/${file} is pinned to ${pin.version}/${pin.bundleSha256}, the file is ${catalog.version}/${catalog.sha256}`);
    }
  }
  checkRegistryNames(catalog, label("catalog.json"));
  checkRegistryNames(registry, label("oss-registry.json"));
  if (!Array.isArray(registry.servers)) throw new Error(`${label("oss-registry.json")}: no servers array`);
  const problems = registry.servers.flatMap(serverProblems);
  const ids = registry.servers.map((server) => server.id);
  for (const id of new Set(ids)) if (ids.indexOf(id) !== ids.lastIndexOf(id)) problems.push(`server ${id}: emitted twice`);
  if (problems.length > 0) throw new Error(`${label("oss-registry.json")}:\n  ${problems.join("\n  ")}`);
  return { slot, version: catalog.version, bundleSha256: catalog.sha256, catalog, registry };
}
