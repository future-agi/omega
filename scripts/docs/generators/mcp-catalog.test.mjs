// Tests for the MCP catalog table generator.
//
//   node --test scripts/docs/generators/mcp-catalog.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT } from "../lib.mjs";
import { PAGE, SOURCE, fillRegion, generate, literalText, readCatalog, readPublishers, renderCatalogTable } from "./mcp-catalog.mjs";

const FIXTURE = [
  "export const MCP_SERVER_CATALOG: readonly McpCatalogServer[] = Object.freeze([",
  "  {",
  '    id: "filesystem", // a trailing comment',
  '    name: "Filesystem",',
  '    description: "Read {files} and [dirs] | pipes",',
  '    transport: "stdio",',
  '    command: "npx",',
  '    args: ["-y", "@modelcontextprotocol/server-filesystem"],',
  "    trusted: false",
  "  },",
  "  // { id: 'commented-out' },",
  "  /* a block comment */",
  '  { id: "remote", name: "Remote", description: "Hosted", transport: "http", url: "https://mcp.example.com/mcp", auth: "oauth", trusted: true }',
  "] as const);",
  ""
].join("\n");

test("comments are removed but strings, including URLs, are kept whole", () => {
  const text = literalText('[ "a//b", // gone\n `c` /* gone */ ]', 0);
  assert.equal(text, '[ "a//b", \n `c`  ]');
});

test("the catalog literal is read as data, in order, with commented-out entries left out", () => {
  const entries = readCatalog(FIXTURE);
  assert.deepEqual(entries.map((entry) => entry.id), ["filesystem", "remote"]);
  assert.equal(entries[1].url, "https://mcp.example.com/mcp");
});

test("a source without the catalog, or an entry with no id, fails", () => {
  assert.throws(() => readCatalog("export const OTHER = [];"), /no `export const MCP_SERVER_CATALOG/);
  assert.throws(() => readCatalog('export const MCP_SERVER_CATALOG = Object.freeze([{ transport: "stdio" }]);'), /no string id/);
});

test("each row names the id, the command or URL, the auth, the trust and the publisher, and escapes pipes", () => {
  const table = renderCatalogTable(readCatalog(FIXTURE), { filesystem: "reference" });
  const rows = table.split("\n").filter((line) => line.startsWith("| `"));
  assert.deepEqual(rows, [
    "| `filesystem` | Filesystem | stdio | `npx -y @modelcontextprotocol/server-filesystem` | — | no | MCP reference | Read {files} and [dirs] \\| pipes |",
    "| `remote` | Remote | http | `https://mcp.example.com/mcp` | oauth | yes | — | Hosted |"
  ]);
  assert.match(table, /\| \[Published by\]\(\.\.\/\.\.\/reference\/connector-catalog\.md#who-publishes-the-servers\) \|/);
});

test("publishers are read from the generated module's provenance header", () => {
  const header = ["// Where each entry comes from:", "//   filesystem: overlay, publisher reference", "//   close: bundle close/close-mcp, publisher vendor", "// other: x, publisher y"].join("\n");
  assert.deepEqual(readPublishers(header), { filesystem: "reference", close: "vendor" });
});

test("the region's body is replaced and the text around it is kept", () => {
  const page = ["# MCP", "", "<!-- mcp-catalog -->", "old", "<!-- /mcp-catalog -->", "after"].join("\n");
  assert.equal(fillRegion(page, "NEW"), ["# MCP", "", "<!-- mcp-catalog -->", "", "NEW", "", "<!-- /mcp-catalog -->", "after"].join("\n"));
  assert.equal(fillRegion(fillRegion(page, "NEW"), "NEW"), fillRegion(page, "NEW"), "idempotent");
  assert.throws(() => fillRegion("# MCP", "x"), /needs one/);
});

test("the repository's catalog is read, and the page's table lists every entry", () => {
  const source = readFileSync(path.join(REPO_ROOT, SOURCE), "utf8");
  const entries = readCatalog(source);
  const { page } = generate();
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.ok(page.includes(`| \`${entry.id}\` |`), `${entry.id} is on ${PAGE}`);
  const publishers = readPublishers(source);
  for (const entry of entries) assert.ok(["vendor", "reference", "futureagi"].includes(publishers[entry.id]), `${entry.id} names its publisher`);
});

test("the changelog's Unreleased notes never point a reader at a server the catalog leaves out", () => {
  const source = readFileSync(path.join(REPO_ROOT, SOURCE), "utf8");
  const listed = new Set(readCatalog(source).map((entry) => entry.id));
  // The generated module's header names every server the shared catalog knows and the catalog does not list.
  const leftOut = new Set([...source.matchAll(/^\/\/ {3}([a-z0-9-]+) \([^)]*\), /gm)].map((match) => match[1]));
  assert.ok(leftOut.has("sentry-remote") && !listed.has("sentry-remote"), "the header still names the servers left out");
  const changelog = readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
  const start = changelog.indexOf("\n## Unreleased");
  const unreleased = changelog.slice(start, changelog.indexOf("\n## ", start + 1));
  const advised = [...unreleased.matchAll(/\b(?:[Uu]se|[Cc]onnect|points? at) `([a-z0-9-]+)`/g)]
    .map((match) => match[1])
    .filter((id) => leftOut.has(id));
  assert.deepEqual(advised, [], "an Unreleased entry tells readers to use a server the catalog does not list");
});

// Lines of `prose` that name a left-out server: its exact id, always; its vendor's name only when
// that vendor has no listed server, since a listed alternative (atlassian beside atlassian-rovo-mcp,
// neon beside neon-mcp, todoist-local beside todoist) is named the same way.
function leftOutNamedIn(prose, leftOut, listedVendors) {
  // A vendor's name as prose writes it: each part of its key capitalised, the rest in any case.
  const anyCase = (text) => [...text].map((char) => (/[a-z]/.test(char) ? `[${char}${char.toUpperCase()}]` : char)).join("");
  const asName = (vendor) => vendor.split("-").map((part) => part[0].toUpperCase() + anyCase(part.slice(1))).join("[ -]?");
  // Close's name is also an ordinary verb on this page ("Close every client"), so only its id counts.
  const ordinaryWords = new Set(["close"]);
  const named = [];
  for (const { id, vendor } of leftOut) {
    const ids = [id, ...(listedVendors.has(vendor) ? [] : [vendor])].map((name) => `\`${name}\``);
    const names = ordinaryWords.has(vendor) || listedVendors.has(vendor) ? [] : [new RegExp(`(?<![\\w-])${asName(vendor)}(?![\\w-])`)];
    for (const line of prose.split("\n")) {
      if (ids.some((text) => line.includes(text)) || names.some((pattern) => pattern.test(line))) named.push(`${id}: ${line.slice(0, 80)}`);
    }
  }
  return named;
}

test("the MCP page's prose names no server the catalog leaves out", () => {
  const source = readFileSync(path.join(REPO_ROOT, SOURCE), "utf8");
  // Each header line names the left-out id and its shared-catalog key, `id (vendor/server), reason`.
  const leftOut = [...source.matchAll(/^\/\/ {3}([a-z0-9-]+) \(([a-z0-9-]+)\/[^)]*\), /gm)].map((match) => ({ id: match[1], vendor: match[2] }));
  assert.ok(leftOut.some((server) => server.id === "slack"), "the header still names the servers left out");
  // Each provenance line of a listed bundle server, `id: bundle vendor/provider, publisher ...`.
  const listedVendors = new Set([...source.matchAll(/^\/\/ {3}[a-z0-9-]+: bundle ([a-z0-9-]+)\//gm)].map((match) => match[1]));
  assert.ok(listedVendors.has("atlassian") && !listedVendors.has("slack"), "the header still names the listed servers' vendors");
  const page = readFileSync(path.join(REPO_ROOT, PAGE), "utf8");
  // Prose only: not fenced code, and not the generated catalog table, which lists servers by design.
  const outside = page.split("<!-- mcp-catalog -->")[0] + (page.split("<!-- /mcp-catalog -->")[1] ?? "");
  const prose = outside.split(/^```.*$/m).filter((_, index) => index % 2 === 0).join("\n");
  const named = leftOutNamedIn(prose, leftOut, listedVendors);
  assert.deepEqual(named, [], `${PAGE} names a server the catalog leaves out; say why on reference/connector-catalog.md#servers-the-catalog-leaves-out instead`);
  // Canary: the gate still catches prose that points at a left-out server, by id or by a vendor with no listed server.
  assert.equal(leftOutNamedIn("Connect `sentry-remote` to read issues.", leftOut, listedVendors).length, 1);
  assert.equal(leftOutNamedIn("Point the agent at Slack's hosted server.", leftOut, listedVendors).length, 1);
  assert.equal(leftOutNamedIn("Atlassian's listed server signs in with a key.", leftOut, listedVendors).length, 0);
});
