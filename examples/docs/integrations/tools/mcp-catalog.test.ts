// The MCP server catalog page: every entry's one-line setup runs through `omega mcp add` in a fresh
// home, and core's `loadOmegaMcpServers` reads back exactly the entry the catalog states. The rest
// checks the data the page is built from: names, URLs, variables, access, and the page itself.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadOmegaMcpServers, MCP_SERVER_CATALOG, type OmegaMcpServerConfig } from "@omega/core";
import type * as CatalogModule from "./mcp-catalog.ts";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const PAGE = join(REPO, "docs/public-docs/integrations/tools/mcp-catalog.md");

// Loaded so that, before the catalog exists, each test fails by name rather than the file failing.
// Only a missing module is tolerated; any other load error fails every test with its own message.
const catalog = (await import("./mcp-catalog.ts").catch((error: unknown) => {
  if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return undefined;
  throw error;
})) as typeof CatalogModule | undefined;
function entries(): readonly CatalogModule.McpCatalogEntry[] {
  assert.ok(catalog, "examples/docs/integrations/tools/mcp-catalog.ts exports MCP_CATALOG");
  return catalog.MCP_CATALOG;
}

/** The `omega mcp add` argv of a setup line, as a shell splits it: on spaces, single quotes removed. */
function addArgs(setup: string): string[] {
  const words = setup.split(" ").map((word) => word.replace(/^'(.*)'$/, "$1"));
  assert.deepEqual(words.slice(0, 3), ["omega", "mcp", "add"], setup);
  return words.slice(2);
}

/** Runs each setup through the CLI's `omega mcp add` in one fresh home and returns what core reads. */
async function addAll(setups: readonly string[]): Promise<{ servers: OmegaMcpServerConfig[]; printed: string[] }> {
  const { mcpCommand } = (await import(join(REPO, "packages/cli/dist/mcp-command.js"))) as {
    mcpCommand(args: readonly string[], io: { stdout(text: string): void; env: NodeJS.ProcessEnv }): Promise<number>;
  };
  const home = mkdtempSync(join(tmpdir(), "omega-mcp-catalog-"));
  const printed: string[] = [];
  try {
    for (const setup of setups) {
      const status = await mcpCommand(addArgs(setup), { stdout: (text) => printed.push(text), env: { OMEGA_HOME: home } });
      assert.equal(status, 0, `${setup}\n${printed.at(-1) ?? ""}`);
    }
    return { servers: await loadOmegaMcpServers({ configPath: join(home, "config.json") }), printed };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("every setup line writes the entry the catalog states, and loadOmegaMcpServers reads it back", async () => {
  const list = entries();
  const { servers, printed } = await addAll(list.map((entry) => entry.setup));
  assert.equal(servers.length, list.length);
  for (const entry of list) {
    const stored = servers.find((server) => server.name === entry.name);
    assert.deepEqual(stored, entry.config, entry.setup);
  }
  for (const line of printed) assert.match(line, /^Added (?:remote )?MCP server '[a-z0-9-]+' .*\((?:(?:http|sse), )?user scope, gated\)/);
});

test("a setup line runs as typed through the omega binary", () => {
  const entry = entries().find((candidate) => candidate.setup.includes(" -- "));
  assert.ok(entry, "an entry passes server flags after --");
  const home = mkdtempSync(join(tmpdir(), "omega-mcp-catalog-bin-"));
  try {
    const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
    const run = spawnSync(process.execPath, [CLI, "mcp", ...addArgs(entry.setup)], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const stored = JSON.parse(readFileSync(join(home, ".omega", "config.json"), "utf8")) as { mcpServers: unknown[] };
    assert.deepEqual(stored.mcpServers, [entry.config]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the catalog holds 30 to 50 servers with unique names, each in a page section", () => {
  const list = entries();
  assert.ok(list.length >= 30 && list.length <= 50, `${list.length} servers`);
  const names = list.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "unique names");
  for (const entry of list) {
    assert.match(entry.name, /^[a-z0-9][a-z0-9-]*$/, entry.name);
    assert.equal(entry.config.name, entry.name);
    assert.ok(catalog!.MCP_CATALOG_CATEGORIES.includes(entry.category), entry.name);
    assert.ok(entry.vendor.length > 0 && entry.summary.endsWith("."), entry.name);
  }
});

test("a stdio entry starts a command and an http entry names an https endpoint and its token variable", () => {
  for (const entry of entries()) {
    if (entry.transport === "stdio") {
      assert.ok(["npx", "uvx", "pipx"].includes(entry.config.command ?? ""), entry.name);
      assert.equal(entry.config.url, undefined, entry.name);
    } else {
      assert.equal(entry.config.command, undefined, entry.name);
      assert.equal(new URL(entry.config.url ?? "").protocol, "https:", entry.name);
      assert.deepEqual(entry.authEnv, [entry.config.authTokenEnv], entry.name);
    }
  }
});

test("docs and repository links are https", () => {
  for (const entry of entries()) {
    assert.equal(new URL(entry.docsUrl).protocol, "https:", entry.name);
    if (entry.verified.repository !== undefined) {
      assert.match(entry.verified.repository, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/, entry.name);
    }
  }
});

test("no entry holds a secret: variables are named, their values come from your shell", () => {
  const secretShapes = [/\bsk_(?:live|test)_/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bxox[abps]-/, /\bAKIA[0-9A-Z]{16}\b/, /\b[a-f0-9]{32,}\b/i];
  for (const entry of entries()) {
    const text = JSON.stringify(entry);
    for (const shape of secretShapes) assert.doesNotMatch(text, shape, entry.name);
    assert.equal(entry.config.headers, undefined, entry.name);
    for (const name of entry.authEnv) assert.match(name, /^[A-Z][A-Z0-9_]*$/, entry.name);
    if (entry.transport === "stdio") {
      const env = entry.config.env ?? {};
      assert.deepEqual(Object.keys(env), entry.authEnv, entry.name);
      for (const value of Object.values(env)) assert.equal(value, "", `${entry.name}: an empty value is read from your shell`);
    }
  }
});

test("every server is added untrusted, and each read-write server says what to approve", () => {
  for (const entry of entries()) {
    assert.equal(entry.config.trusted, undefined, entry.name);
    assert.doesNotMatch(entry.setup, /--trusted/, entry.name);
    if (entry.access === "read-write") {
      assert.ok((entry.approval ?? "").length > 0, `${entry.name} needs approval guidance`);
    } else {
      assert.equal(entry.approval, undefined, entry.name);
    }
  }
});

test("a setup line quotes every word a shell would expand", () => {
  for (const entry of entries()) {
    for (const word of entry.setup.split(" ")) {
      if (/[?*[\]$&;|<>()`"\\!{}#']|^~/.test(word)) assert.match(word, /^'[^'\n]*'$/, `${entry.name}: quote ${word}`);
    }
  }
});

// Packages whose maintainers say they are no longer supported, deprecated or archived.
const UNSUPPORTED_PACKAGES = [
  "@notionhq/notion-mcp-server",
  "@stripe/mcp",
  "@elastic/mcp-server-elasticsearch",
  "@neondatabase/mcp-server-neon",
  "@circleci/mcp-server-circleci",
  "@modelcontextprotocol/server-puppeteer",
  "@modelcontextprotocol/server-postgres",
  "@modelcontextprotocol/server-slack"
];

test("no entry starts a package its maintainers no longer support", () => {
  for (const entry of entries()) {
    const started = (entry.config.args ?? []).map((arg) => arg.replace(/@latest$/, ""));
    for (const name of UNSUPPORTED_PACKAGES) assert.ok(!started.includes(name), `${entry.name} starts ${name}`);
  }
});

// Servers whose default store lives in memory, and the arguments that keep their data.
const PERSISTENT_STORE_ARGS: Readonly<Record<string, readonly string[]>> = {
  chroma: ["--client-type", "persistent", "--data-dir"]
};

test("a server whose default store is in memory is started with a persistent store", () => {
  for (const [name, flags] of Object.entries(PERSISTENT_STORE_ARGS)) {
    const entry = entries().find((candidate) => candidate.name === name);
    if (entry === undefined) continue;
    const args = entry.config.args ?? [];
    const at = args.indexOf(flags[0]!);
    assert.ok(at >= 0, `${name} passes ${flags[0]}`);
    assert.deepEqual(args.slice(at, at + flags.length - 1), flags.slice(0, -1), name);
    assert.ok(args.includes(flags.at(-1)!), `${name} passes ${flags.at(-1)}`);
  }
});

// Tools the vendors document that create, change or send something.
const VENDOR_WRITE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  firecrawl: ["firecrawl_interact"],
  mapbox: ["feedback_tool", "report_tool"],
  notion: ["notion-delete-pages", "notion-calendar-create-events", "notion-spawn-session"]
};
const ACTION_WORDS = /\b(?:creates?|writes?|changes?|updates?|deletes?|sends?|runs?|deploys?|manages?|fills?|clicks?|interacts?|posts?|schedules?|triggers?|upserts?|stores?|files?)\b/i;

test("a server with write tools is read-write and its note names them; a read server's summary names no action", () => {
  for (const [name, tools] of Object.entries(VENDOR_WRITE_TOOLS)) {
    const entry = entries().find((candidate) => candidate.name === name);
    assert.ok(entry, `${name} is listed`);
    assert.equal(entry.access, "read-write", name);
    for (const tool of tools) assert.ok((entry.approval ?? "").includes(tool), `${name} note names ${tool}`);
  }
  for (const entry of entries()) {
    if (entry.access === "read") assert.doesNotMatch(entry.summary, ACTION_WORDS, entry.name);
  }
});

// Where the vendor's documentation names the variable differently from the CLI's recipe.
const VENDOR_VARIABLES: Readonly<Record<string, string>> = {
  semgrep: "SEMGREP_APP_TOKEN",
  cloudflare: "CLOUDFLARE_API_TOKEN",
  "hugging-face": "HF_TOKEN",
  zapier: "ZAPIER_MCP_TOKEN",
  planetscale: "PLANETSCALE_API_TOKEN",
  motherduck: "MOTHERDUCK_TOKEN"
};

test("an entry uses the variable name its vendor documents", () => {
  for (const [name, variable] of Object.entries(VENDOR_VARIABLES)) {
    const entry = entries().find((candidate) => candidate.name === name);
    assert.ok(entry, `${name} is listed`);
    assert.deepEqual(entry.authEnv, [variable], name);
    assert.equal(entry.config.authTokenEnv ?? Object.keys(entry.config.env ?? {})[0], variable, name);
  }
});

test("notion is Notion's hosted server with a workspace owner's MCP token, read-write, on Business and Enterprise plans", () => {
  const entry = entries().find((candidate) => candidate.name === "notion");
  assert.ok(entry, "notion is listed");
  assert.equal(entry.transport, "http");
  assert.equal(entry.setup, "omega mcp add notion --url https://mcp.notion.com/mcp --auth-token-env NOTION_MCP_TOKEN");
  assert.deepEqual(entry.config, { name: "notion", url: "https://mcp.notion.com/mcp", authTokenEnv: "NOTION_MCP_TOKEN" });
  assert.equal(entry.access, "read-write");
  assert.match(entry.approval ?? "", /page/i);
  assert.match(entry.approval ?? "", /database/i);
  assert.match(entry.approval ?? "", /delet/i);
  assert.match(entry.approval ?? "", /calendar/i);
  assert.match(entry.approval ?? "", /Custom Agent session/);
  const credential = (entry as { credential?: string }).credential ?? "";
  assert.match(credential, /Business and Enterprise/);
  assert.match(credential, /workspace owner/);
  assert.match(credential, /not documented/);
  assert.equal(entry.docsUrl, "https://developers.notion.com/guides/mcp/get-started-with-mcp");
});

test("cloudflare asks for an API token, not the legacy Global API Key", () => {
  const entry = entries().find((candidate) => candidate.name === "cloudflare");
  assert.ok(entry, "cloudflare is listed");
  assert.deepEqual(entry.authEnv, ["CLOUDFLARE_API_TOKEN"]);
  assert.equal(entry.config.authTokenEnv, "CLOUDFLARE_API_TOKEN");
});

test("clickhouse's note says destructive statements also need CLICKHOUSE_ALLOW_DROP", () => {
  const entry = entries().find((candidate) => candidate.name === "clickhouse");
  assert.ok(entry, "clickhouse is listed");
  assert.match(entry.approval ?? "", /CLICKHOUSE_ALLOW_WRITE_ACCESS/);
  assert.match(entry.approval ?? "", /CLICKHOUSE_ALLOW_DROP/);
});

test("every hosted entry says which credential to create, and its row shows it", () => {
  const page = readFileSync(PAGE, "utf8");
  for (const entry of entries()) {
    if (entry.transport !== "http") continue;
    const credential = (entry as { credential?: unknown }).credential;
    assert.equal(typeof credential, "string", `${entry.name} credential`);
    assert.ok((credential as string).length > 0 && (credential as string).endsWith("."), entry.name);
    const row = page.split("\n").find((line) => line.includes(`\`${entry.setup}\``)) ?? "";
    assert.ok(row.includes(credential as string), `${entry.name} row shows its credential`);
  }
});

test("the page's tested example is a catalog setup line", () => {
  const page = readFileSync(PAGE, "utf8");
  const fence = page.split("<!-- verified-by: examples/docs/integrations/tools/mcp-catalog.test.ts -->\n```bash\n")[1];
  assert.ok(fence, "the page has a verified-by example");
  const line = fence.split("\n")[0];
  assert.ok(entries().some((entry) => entry.setup === line), line);
});

test("an entry the CLI's connector recipes also list asks for the same variables", async () => {
  const { CONNECTOR_CATALOG } = (await import(join(REPO, "packages/cli/dist/chat/connector-recipes.generated.js"))) as {
    CONNECTOR_CATALOG: readonly {
      id: string;
      requiresEnv?: readonly string[];
      server: { url?: string; authTokenEnv?: string; command?: string; args?: readonly string[] };
    }[];
  };
  let matched = 0;
  for (const entry of entries()) {
    const recipe = CONNECTOR_CATALOG.find(({ server }) =>
      entry.transport === "http"
        ? server.url === entry.config.url
        : server.command === entry.config.command && JSON.stringify(server.args) === JSON.stringify(entry.config.args));
    if (recipe === undefined) continue;
    matched += 1;
    if (VENDOR_VARIABLES[entry.name] !== undefined) continue;
    assert.deepEqual(entry.authEnv, recipe.requiresEnv ?? [], `${entry.name} and recipe ${recipe.id}`);
    if (entry.transport === "http") assert.equal(entry.config.authTokenEnv, recipe.server.authTokenEnv, entry.name);
  }
  assert.ok(matched >= 20, `${matched} entries match a recipe`);
});

test("each entry was checked: a registry lookup, or the same server in MCP_SERVER_CATALOG", () => {
  for (const entry of entries()) {
    const { verified } = entry;
    if (verified.source === "omega-catalog") {
      assert.equal(entry.transport, "http", entry.name);
    } else {
      assert.ok(verified.package && verified.version, entry.name);
      const started = (entry.config.args ?? []).map((arg) => arg.replace(/@latest$/, ""));
      assert.ok(started.includes(verified.package), `${entry.name} starts ${verified.package}`);
    }
    if (verified.catalogId !== undefined) {
      const listed = MCP_SERVER_CATALOG.find((server) => server.id === verified.catalogId);
      assert.ok(listed, `${verified.catalogId} is in MCP_SERVER_CATALOG`);
      assert.equal(listed.transport, entry.transport, entry.name);
      if (entry.transport === "http") {
        assert.equal(listed.url, entry.config.url, entry.name);
      } else {
        assert.equal(listed.command, entry.config.command, entry.name);
        assert.deepEqual(listed.args, entry.config.args?.slice(0, listed.args?.length ?? 0), entry.name);
      }
    } else {
      assert.ok(verified.repository, `${entry.name} records the repository its registry lists`);
    }
  }
});

test("the page lists every setup line, variable and approval note, in the catalog's order", () => {
  const page = readFileSync(PAGE, "utf8");
  const shown = [...page.matchAll(/`(omega mcp add [^`]+)`/g)].map((match) => match[1]);
  assert.deepEqual(shown, entries().map((entry) => entry.setup));
  for (const entry of entries()) {
    const row = page.split("\n").find((line) => line.includes(`\`${entry.setup}\``)) ?? "";
    for (const name of entry.authEnv) assert.ok(row.includes(`\`${name}\``), `${entry.name} row names ${name}`);
    assert.ok(row.includes(entry.access === "read" ? "| read |" : "read-write"), `${entry.name} row access`);
    if (entry.approval !== undefined) assert.ok(row.includes(entry.approval), `${entry.name} row approval`);
    assert.ok(row.includes(`(${entry.docsUrl})`), `${entry.name} row links its docs`);
  }
  for (const category of catalog!.MCP_CATALOG_CATEGORIES) assert.ok(page.includes(`\n## ${category}\n`), category);
});

test("main prints and returns each setup line once, in page order", async (t) => {
  const setups = entries().map((entry) => entry.setup);
  const log = t.mock.method(console, "log", () => {});
  assert.deepEqual(await catalog!.main(), setups);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), setups);
});
