/**
 * The client configurations in examples/docs/get-started/mcp/ (spec A4.8 verification 3): every
 * file parses in its client's format, names the `omega-docs` server, and, with this checkout's
 * path filled in, starts a server that completes `initialize` and `tools/list`. The one-click
 * install links are built from the same files and decode back to the same command.
 *
 *   node --test scripts/docs/mcp/mcp-configs.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, installLinks, materialize, readConfig, readConfigs, shellWords, tomlTable } from "./links.mjs";
import { startClient } from "./test-client.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SERVER = path.join(REPO, "scripts", "docs", "mcp", "server.mjs");
// Named one by one, so the docs gates can see which runner covers each file a page includes.
const CONFIG_FILES = [
  "examples/docs/get-started/mcp/claude-code.sh",
  "examples/docs/get-started/mcp/codex.toml",
  "examples/docs/get-started/mcp/cursor.json",
  "examples/docs/get-started/mcp/gemini-cli.json",
  "examples/docs/get-started/mcp/vscode.json",
  "examples/docs/get-started/mcp/windsurf.json",
  "examples/docs/get-started/mcp/zed.json"
];
const CLIENTS = CONFIG_FILES.map((file) => path.posix.basename(file).replace(/\.\w+$/, ""));
const scratch = mkdtempSync(path.join(tmpdir(), "omega-docs-mcp-configs-"));
// The servers these configs start must not build into, or read, the reader's .omega/docs-site.
const env = { ...process.env, NODE_NO_WARNINGS: "1", OMEGA_DOCS_SITE: path.join(scratch, "site"), OMEGA_DOCS_FEEDBACK: path.join(scratch, "feedback.jsonl") };

after(() => rmSync(scratch, { recursive: true, force: true }));

/** The absolute path of a command, the way a client's spawn finds it on PATH. */
function resolveCommand(command) {
  if (path.isAbsolute(command)) return existsSync(command) ? command : null;
  const found = spawnSync(process.platform === "win32" ? "where" : "which", [command], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.split("\n")[0].trim() : null;
}

test("one config per client, each naming omega-docs in its client's own format", () => {
  const configs = readConfigs(REPO);
  assert.deepEqual(configs.map((config) => config.file), CONFIG_FILES);
  const filled = configs.map((config) => materialize(config, REPO));
  for (const config of filled) {
    assert.equal(config.command, "node", config.file);
    assert.equal(config.args[0], SERVER, `${config.file}: the server path, filled in`);
  }
  assert.equal(new Set(filled.map((config) => JSON.stringify(config.args))).size, 1, "every client starts the same command");
});

test("the readers reject configs that do not name the server the way the client needs", () => {
  assert.deepEqual(shellWords(`claude mcp add -s user omega-docs -- node "$PWD/a b.mjs" --x`), ["claude", "mcp", "add", "-s", "user", "omega-docs", "--", "node", "$PWD/a b.mjs", "--x"]);
  assert.throws(() => readConfig("x.sh", "claude mcp add omega-docs node server.mjs\n"), /expected `claude mcp add/);
  assert.deepEqual(tomlTable('[other]\ncommand = "x"\n[mcp_servers.omega-docs]\ncommand = "node" # the runtime\nargs = ["a", "b"]\n', "mcp_servers.omega-docs"), { command: "node", args: ["a", "b"] });
  assert.throws(() => readConfig("x.json", '{"mcpServers":{"other":{"command":"node"}}}'), /no "omega-docs" server/);
});

for (const client of CLIENTS) {
  test(`${client}: the filled-in command starts and completes initialize + tools/list`, async () => {
    const config = materialize(readConfigs(REPO).find((candidate) => candidate.client === client), REPO);
    const command = resolveCommand(config.command);
    assert.ok(command, `${config.file}: \`${config.command}\` is not on PATH`);
    assert.ok(existsSync(config.args[0]), `${config.file}: ${config.args[0]} does not exist`);
    const server = startClient(command, config.args, { cwd: scratch, env, timeoutMs: 30_000 });
    try {
      const init = await server.initialize("2025-06-18");
      assert.equal(init.serverInfo.name, "omega-docs");
      const list = await server.request("tools/list");
      assert.ok(list.result.tools.some((tool) => tool.name === "search_docs"), `${config.file}: tools/list`);
      assert.deepEqual(server.stray, [], "nothing but JSON-RPC on stdout");
      assert.equal(existsSync(env.OMEGA_DOCS_SITE), false, "starting and listing builds nothing");
    } finally {
      await server.close();
    }
  });
}

test("install links: Cursor and VS Code, built from cursor.json and vscode.json, with this checkout's path", () => {
  const links = installLinks(REPO);
  const cursor = new URL(links.cursor);
  assert.equal(`${cursor.protocol}//${cursor.host}${cursor.pathname}`, "cursor://anysphere.cursor-deeplink/mcp/install");
  assert.equal(cursor.searchParams.get("name"), "omega-docs");
  assert.deepEqual(JSON.parse(Buffer.from(cursor.searchParams.get("config"), "base64").toString("utf8")), { command: "node", args: [SERVER, "--auto-build"] });
  assert.ok(links.vscode.startsWith("vscode:mcp/install?"));
  assert.deepEqual(JSON.parse(decodeURIComponent(links.vscode.slice("vscode:mcp/install?".length))), { name: "omega-docs", type: "stdio", command: "node", args: [SERVER, "--auto-build"] });
  assert.equal(links.vscodeInsiders.replace("vscode-insiders:", "vscode:"), links.vscode);
  const printed = spawnSync(process.execPath, [SERVER, "links"], { cwd: REPO, env, encoding: "utf8" });
  assert.equal(printed.status, 0, printed.stderr);
  assert.ok(printed.stdout.includes(links.cursor) && printed.stdout.includes(links.vscode));
  assert.ok(existsSync(path.join(REPO, CONFIG_DIR)));
});
