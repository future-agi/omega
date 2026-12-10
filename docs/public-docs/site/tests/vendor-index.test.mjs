/**
 * Checks on the REAL repository, not a fixture: the integrations hub pages list every integration
 * that ships. They write nothing.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 *
 * integrations/by-vendor.md says it lists every vendor Omega integrates with. These checks hold it
 * to the pages and the provider tables that exist, so a new integration page or a new provider in
 * the CLI's catalog cannot land without a row.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { REAL_ROOT } from "./_fixture.mjs";

const HUB = path.join(REAL_ROOT, "docs", "public-docs", "integrations");
const read = (relative) => readFileSync(path.join(HUB, relative), "utf8");

/** Every `.md` under integrations/, as a path relative to it, in POSIX form. */
function pages(directory = HUB) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name.startsWith("_") ? [] : pages(full);
    return entry.name.endsWith(".md") ? [path.relative(HUB, full).split(path.sep).join("/")] : [];
  });
}

/** The `key=value` pairs of a page's line-2 metadata comment. */
function meta(relative) {
  const line = read(relative).split("\n")[1] ?? "";
  return Object.fromEntries([...line.matchAll(/([a-z-]+)=([^\s>]+)/g)].map((match) => [match[1], match[2]]));
}

/** The text of a `## heading` section of `text`, up to the next `## ` heading. */
function section(text, heading) {
  const start = text.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `no "## ${heading}" section`);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

const links = (text, target) => text.includes(`](${target})`) || text.includes(`](${target}#`);

const BY_VENDOR = read("by-vendor.md");
const VENDORS = section(BY_VENDOR, "Vendors");
const INSIDE = section(BY_VENDOR, "Vendors covered inside a page");
const OWN = section(BY_VENDOR, "Omega's own integrations");

test("REAL REPO: the vendor index links every integration page, under a vendor or under Omega's own", () => {
  const integrations = pages().filter((page) => meta(page).type === "integration");
  assert.ok(integrations.length > 0, "no integration pages found");
  const missing = [];
  for (const page of integrations) {
    const vendor = meta(page).vendor;
    const outside = vendor !== undefined && vendor !== "omega";
    if (!links(outside ? VENDORS : OWN, page)) missing.push(`${page} (${outside ? `vendor=${vendor}: the Vendors table` : "Omega's own integrations"})`);
  }
  assert.deepEqual(missing, [], "integration pages with no row in integrations/by-vendor.md");
});

test("REAL REPO: the vendor index names every provider the CLI's catalog lists", () => {
  const models = read("models/index.md");
  const start = models.indexOf("<!-- provider-matrix: cli-catalog -->");
  const end = models.indexOf("<!-- /provider-matrix -->", start);
  assert.ok(start >= 0 && end > start, "models/index.md has no generated cli-catalog table");
  const providers = models
    .slice(start, end)
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => line.split("|")[2].trim().replace(/\s*\(.*\)$/, ""));
  assert.ok(providers.length > 0, "the cli-catalog table has no rows");
  const unnamed = [...new Set(providers)].filter((name) => !BY_VENDOR.includes(name));
  assert.deepEqual(unnamed, [], "providers in the CLI's catalog that integrations/by-vendor.md does not name");
});

test("REAL REPO: the vendor index points at the models.dev catalog, and each prefix it names has a route", () => {
  assert.ok(links(INSIDE, "models/models-dev.md"), "by-vendor.md's 'Vendors covered inside a page' links models/models-dev.md");
  const catalog = read("models/models-dev.md");
  const routed = new Set(
    [...section(catalog, "Routes").matchAll(/^\| `([a-z0-9.-]+):` \|/gm)].map((match) => match[1])
  );
  assert.ok(routed.size > 0, "models-dev.md's Routes table has no rows");
  const bullet = INSIDE.split("\n").find((line) => line.includes("](models/models-dev.md"));
  const named = [...bullet.matchAll(/`([a-z0-9.-]+):`/g)].map((match) => match[1]);
  assert.ok(named.length > 0, "the models.dev bullet names no prefix");
  assert.deepEqual(named.filter((prefix) => !routed.has(prefix)), [], "prefixes the vendor index names that have no route in models-dev.md");
});

test("REAL REPO: the Models card on the integrations hub points at the models.dev catalog", () => {
  const card = read("index.md")
    .split("\n")
    .find((line) => line.startsWith("- [Model providers](models/index.md)"));
  assert.ok(card, "integrations/index.md has no Model providers card");
  assert.ok(links(card, "models/models-dev.md"), "the Model providers card links models/models-dev.md");
});
