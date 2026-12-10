import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "../lib.mjs";
import { PAGE, escapeAngles, fillRegion, generate, packageVersion, readArray, registryVersionNote, renderRecipeTables, withdrawnWhy } from "./connector-recipes.mjs";

const SOURCE = [
  "export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = Object.freeze([",
  '  { id: "line", label: "LINE", category: "messaging", summary: "send | read", auth: "api_key", requiresEnv: ["TOKEN"], server: { command: "npx", args: ["-y", "@line/x"] }, publisher: "vendor" },',
  "  // a comment with a // url",
  '  { id: "linear", label: "Linear", category: "dev", summary: "issues", auth: "oauth", setupNote: "run `omega mcp login linear`", server: { url: "https://mcp.linear.app/mcp" }, publisher: "vendor" },',
  '  { id: "fetch", label: "Fetch", category: "search", summary: "pages", auth: "none", server: { command: "uvx", args: ["mcp-server-fetch"] }, publisher: "reference" }',
  "]);",
  "export const WITHDRAWN_CONNECTORS: readonly WithdrawnConnector[] = Object.freeze([",
  '  { id: "slack", label: "Slack", reason: "archived" }',
  "]);"
].join("\n");

test("reads both literals as data", () => {
  assert.deepEqual(readArray(SOURCE, "CONNECTOR_CATALOG").map((recipe) => recipe.id), ["line", "linear", "fetch"]);
  assert.deepEqual(readArray(SOURCE, "WITHDRAWN_CONNECTORS"), [{ id: "slack", label: "Slack", reason: "archived" }]);
  assert.throws(() => readArray("export const OTHER = [];", "CONNECTOR_CATALOG"), /no `export const CONNECTOR_CATALOG/);
});

test("renders one table per category, the needs column, the publisher, and the withdrawn table", () => {
  const body = renderRecipeTables(readArray(SOURCE, "CONNECTOR_CATALOG"), readArray(SOURCE, "WITHDRAWN_CONNECTORS"));
  assert.match(body, /### Messaging\n\n\| Id \| Connector/);
  assert.match(body, /\| `line` \| LINE \| send \\\| read \| `npx -y @line\/x` \| `api_key` \| `TOKEN` \| the vendor \|/);
  assert.match(body, /\| `linear` \| Linear \| issues \| `https:\/\/mcp\.linear\.app\/mcp` \(remote\) \| `oauth` \| run `omega mcp login linear` \| the vendor \|/);
  assert.match(body, /\| `fetch` \| Fetch \| pages \| `uvx mcp-server-fetch` \| `none` \| Nothing \| MCP reference \|/);
  assert.doesNotMatch(body, /### Productivity|### Files/);
  assert.match(body, /### Withdrawn recipes[\s\S]*\| `slack` \| Slack \| Its server was a reference server that upstream archived/);
});

test("a sign-in withdrawal gives the generator's reason as a sentence; a missing detail or an unknown reason is refused", () => {
  const detail = "its OAuth sign-in accepts only a client that registers itself with the server (dynamic client registration), and `omega mcp login` signs in only with a client id you register with the vendor";
  const body = renderRecipeTables([], [{ id: "sentry", label: "Sentry", reason: "sign-in", detail }]);
  assert.match(body, /\| `sentry` \| Sentry \| Its OAuth sign-in accepts only a client that registers itself with the server \(dynamic client registration\), and `omega mcp login` signs in only with a client id you register with the vendor\. \|/);
  assert.throws(() => withdrawnWhy({ id: "x", label: "X", reason: "sign-in" }), /withdrawn recipe x: a sign-in withdrawal needs its detail/);
  assert.throws(() => withdrawnWhy({ id: "y", label: "Y", reason: "other" }), /withdrawn recipe y: unknown reason other/);
});

test("placeholders outside code spans are escaped, inside them they are kept", () => {
  assert.equal(escapeAngles("replace <app_id> in `npx x -a <app_id>`"), "replace &lt;app_id&gt; in `npx x -a <app_id>`");
  const body = renderRecipeTables([{ id: "line", label: "LINE", category: "messaging", summary: "s", auth: "api_key", requiresEnv: ["A", "B"], setupNote: "set <token>", server: { command: "npx" }, publisher: "vendor" }], []);
  assert.match(body, /\| `A`, `B`; set &lt;token&gt; \|/);
});

test("refuses a recipe whose category has no section", () => {
  assert.throws(() => renderRecipeTables([{ id: "x", label: "X", category: "other", summary: "s", auth: "none", server: { url: "https://x" }, publisher: "vendor" }], []), /recipes with no section: x/);
});

test("fills exactly one region", () => {
  assert.equal(fillRegion("a\n<!-- connector-recipes -->\nold\n<!-- /connector-recipes -->\nb", "new"), "a\n<!-- connector-recipes -->\n\nnew\n\n<!-- /connector-recipes -->\nb");
  assert.throws(() => fillRegion("no region", "x"), /needs one/);
});

const launched = (id, command, args) => ({ id, label: id, category: "dev", summary: "s", auth: "none", server: { command, args }, publisher: "vendor" });

test("reads the version a registry-launched recipe names", () => {
  assert.deepEqual(packageVersion(launched("p", "npx", ["-y", "@playwright/mcp@latest"])), { id: "p", version: "latest" });
  assert.deepEqual(packageVersion(launched("s", "npx", ["-y", "@scope/server", "<path>"])), { id: "s", version: undefined });
  assert.deepEqual(packageVersion(launched("n", "npx", ["-y", "plain@1.2.3"])), { id: "n", version: "1.2.3" });
  assert.deepEqual(packageVersion(launched("u", "uvx", ["mcp-server-fetch==0.6.2"])), { id: "u", version: "0.6.2" });
  assert.deepEqual(packageVersion(launched("f", "uvx", ["mcp-server-fetch"])), { id: "f", version: undefined });
  assert.equal(packageVersion(launched("d", "docker", ["run", "image@sha256:abc"])), undefined);
  assert.equal(packageVersion({ id: "r", server: { url: "https://x" } }), undefined);
});

test("the version note is derived from the recipes, so its counts cannot go stale", () => {
  const none = [launched("a", "npx", ["-y", "a"]), launched("b", "uvx", ["b"])];
  assert.equal(registryVersionNote(none), "Entries started by `npx` or `uvx` fetch the server from its package registry when it is not installed: `a` and `b` name no version.");
  const one = [launched("p", "npx", ["-y", "@p/mcp@latest"]), ...none];
  assert.match(registryVersionNote(one), /: `p` names `@latest`; `a` and `b` name no version\.$/);
  const two = [launched("q", "npx", ["-y", "q@latest"]), ...one, launched("v", "npx", ["-y", "v@2.0.0"])];
  assert.match(registryVersionNote(two), /: `q` and `p` name `@latest`; `v` pins `2\.0\.0`; `a` and `b` name no version\.$/);
  const single = [launched("only", "uvx", ["only"])];
  assert.match(registryVersionNote(single), /: `only` names no version\.$/);
  assert.equal(registryVersionNote([{ id: "r", server: { url: "https://x" } }]), undefined);
  assert.doesNotMatch(renderRecipeTables([{ id: "r", label: "R", category: "dev", summary: "s", auth: "none", server: { url: "https://x" }, publisher: "vendor" }], []), /package registry/);
});

test("the page states package versions only inside the generated region", () => {
  const page = readFileSync(path.join(REPO_ROOT, PAGE), "utf8");
  const start = page.indexOf("<!-- connector-recipes -->");
  const end = page.indexOf("<!-- /connector-recipes -->");
  assert.ok(start >= 0 && end > start);
  const outside = page.slice(0, start) + page.slice(end);
  assert.doesNotMatch(outside, /@latest|name no version|names no version/, "a hand-written version count goes stale; the generator writes it");
  const { recipes } = generate();
  const latest = recipes.filter((recipe) => packageVersion(recipe)?.version === "latest").map((recipe) => recipe.id);
  for (const id of latest) assert.ok(page.slice(start, end).includes(`\`${id}\``));
});

test("the committed page is current", () => {
  const { page } = generate();
  assert.ok(page.includes("<!-- generated by scripts/docs/generators/connector-recipes.mjs"));
  assert.equal(page, readFileSync(path.join(REPO_ROOT, PAGE), "utf8"), "run node scripts/docs/generators/connector-recipes.mjs");
});
