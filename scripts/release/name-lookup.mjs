#!/usr/bin/env node
// Who holds each name today, on the public npm and PyPI registries: a read-only lookup for the L16
// receipt (`node scripts/release/name-lookup.mjs --receipt <file>`). It sends GET requests only; it never
// logs in, reserves or publishes. For every name we ship, every defensive neighbour and every
// third-party-held name in release/distribution.json it records: free (404), or held with the
// maintainers, latest version and first publish date the registry reports. Reserving names is an
// owner action at the launch gate; this shows what that action has to cover.

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, loadDistribution, normalizePypiName, npmNameMap, npmScope } from "./coordinates.mjs";

const NPM = "https://registry.npmjs.org/";
const PYPI = "https://pypi.org/pypi/";

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: "application/json" }, redirect: "follow" });
  if (response.status === 404) return { status: 404 };
  if (!response.ok) return { status: response.status };
  return { status: response.status, body: await response.json() };
}

export async function lookupNpm(name) {
  const { status, body } = await getJson(`${NPM}${name.replace("/", "%2f")}`);
  if (status === 404) return { registry: "npm", name, held: false };
  if (!body) return { registry: "npm", name, held: "unknown", status };
  return {
    registry: "npm",
    name,
    held: true,
    maintainers: (body.maintainers ?? []).map((entry) => entry.name),
    latest: body["dist-tags"]?.latest,
    created: body.time?.created,
    unpublished: body.time?.unpublished !== undefined
  };
}

export async function lookupPypi(name) {
  const { status, body } = await getJson(`${PYPI}${normalizePypiName(name)}/json`);
  if (status === 404) return { registry: "pypi", name, held: false };
  if (!body) return { registry: "pypi", name, held: "unknown", status };
  const uploads = Object.values(body.releases ?? {}).flat().map((file) => file.upload_time_iso_8601).filter(Boolean).sort();
  return { registry: "pypi", name, held: true, author: body.info?.author || body.info?.author_email || undefined, latest: body.info?.version, created: uploads[0] };
}

export async function lookupAll(dist) {
  const npmShipped = [...npmNameMap(dist).values()];
  const groups = {
    ours: npmShipped.map((name) => ["npm", name]),
    defensive: [...dist.defensive.npm.map((name) => ["npm", name]), ...(dist.defensive.pypi ?? []).map((name) => ["pypi", name])],
    thirdParty: [["npm", "@omega/cli"], ["npm", "@omega/core"], ["npm", "@omega/sdk"], ...(dist.thirdPartyHeld.pypi ?? []).map((name) => ["pypi", name])]
  };
  const scope = npmScope(dist);
  const search = await getJson(`${NPM}-/v1/search?text=scope:${scope.slice(1)}&size=20`);
  const result = {
    at: new Date().toISOString(),
    scope,
    // Packages already published under the scope. Who owns the scope itself cannot be read without logging
    // in as a member (`npm org ls`), so that check stays with the org account at the launch gate.
    scopePackages: (search.body?.objects ?? []).map((entry) => entry.package?.name).filter((name) => typeof name === "string" && name.startsWith(`${scope}/`)),
    groups: {}
  };
  for (const [group, names] of Object.entries(groups)) {
    result.groups[group] = [];
    for (const [registry, name] of names) result.groups[group].push(registry === "npm" ? await lookupNpm(name) : await lookupPypi(name));
  }
  return result;
}

async function main() {
  const { values } = parseArgs({ options: { receipt: { type: "string" }, config: { type: "string" } } });
  const result = await lookupAll(loadDistribution(values.config ?? DISTRIBUTION_FILE));
  process.stdout.write(`scope ${result.scope}: ${result.scopePackages.length} package(s) published under it${result.scopePackages.length ? ` (${result.scopePackages.join(", ")})` : ""}; owning the scope is checked by the org account (npm org ls)\n`);
  for (const [group, entries] of Object.entries(result.groups)) {
    for (const entry of entries) {
      const who = entry.held === true ? `held${entry.maintainers ? ` by ${entry.maintainers.join(", ")}` : entry.author ? ` by ${entry.author}` : ""} (latest ${entry.latest ?? "?"}, first ${entry.created ?? "?"})` : entry.held === false ? "free" : `unknown (HTTP ${entry.status})`;
      process.stdout.write(`${group.padEnd(10)} ${entry.registry.padEnd(5)} ${entry.name.padEnd(36)} ${who}\n`);
    }
  }
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`name-lookup failed: ${error.message}\n`);
    process.exit(1);
  });
}
