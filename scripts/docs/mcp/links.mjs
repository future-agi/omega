/**
 * @module docs-mcp/links
 *
 * The client configurations in `examples/docs/get-started/mcp/`, read as data, and the one-click
 * install links built from them.
 *
 * One file per client, in the client's own format: `claude-code.sh` (the `claude mcp add`
 * command), `codex.toml`, `cursor.json`, `vscode.json`, `windsurf.json`, `zed.json` and
 * `gemini-cli.json`. Each names the server `omega-docs` and says where the checkout is in one of
 * three ways: `"$PWD"` (the shell command runs from the checkout), `${workspaceFolder}` (Cursor and
 * VS Code, with the checkout open as the workspace), or the placeholder `/path/to/omega`.
 *
 * `materialize` fills in the checkout's absolute path, which is what a static docs page cannot
 * know and why `node scripts/docs/mcp/server.mjs links` exists: it prints the Cursor and VS Code
 * install links and the filled-in entries for this machine. mcp-configs.test.mjs starts every
 * materialized command and completes the MCP handshake with it, so a config that stops working
 * fails CI.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./site.mjs";

export const CONFIG_DIR = "examples/docs/get-started/mcp";
export const SERVER_NAME = "omega-docs";
export const PLACEHOLDER = "/path/to/omega";

/** Split a shell word list, honouring double and single quotes (enough for the config command). */
export function shellWords(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (const char of text.trim()) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + char;
  }
  if (quote) throw new Error(`unterminated ${quote} in: ${text}`);
  if (word !== null) words.push(word);
  return words;
}

/** The `[mcp_servers.<name>]` table of a TOML file: its string, number and string-array keys. */
export function tomlTable(text, table) {
  const values = {};
  let inside = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      inside = header[1].trim() === table;
      continue;
    }
    if (!inside) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!pair) throw new Error(`cannot read TOML line: ${raw}`);
    values[pair[1]] = JSON.parse(pair[2]);
  }
  return values;
}

/** Read one config file into `{ client, file, command, args }` (paths as written, not filled in). */
export function readConfig(file, text) {
  const client = path.basename(file).replace(/\.(sh|toml|json)$/, "");
  if (file.endsWith(".sh")) {
    const line = text.split("\n").find((candidate) => /^\s*claude mcp add\b/.test(candidate));
    if (!line) throw new Error(`${file}: no \`claude mcp add\` line`);
    const words = shellWords(line);
    const separator = words.indexOf("--");
    if (separator < 0 || words[separator - 1] !== SERVER_NAME) throw new Error(`${file}: expected \`claude mcp add [options] ${SERVER_NAME} -- <command> [args]\``);
    return { client, file, command: words[separator + 1], args: words.slice(separator + 2) };
  }
  if (file.endsWith(".toml")) {
    const table = tomlTable(text, `mcp_servers.${SERVER_NAME}`);
    if (typeof table.command !== "string") throw new Error(`${file}: [mcp_servers.${SERVER_NAME}] has no command`);
    return { client, file, command: table.command, args: table.args ?? [] };
  }
  const json = JSON.parse(text);
  const entry = json.mcpServers?.[SERVER_NAME] ?? json.servers?.[SERVER_NAME] ?? json.context_servers?.[SERVER_NAME];
  if (!entry || typeof entry.command !== "string") throw new Error(`${file}: no "${SERVER_NAME}" server with a command`);
  return { client, file, command: entry.command, args: entry.args ?? [] };
}

/** Every client config, in file-name order. */
export function readConfigs(repoRoot = REPO_ROOT) {
  const dir = path.join(repoRoot, ...CONFIG_DIR.split("/"));
  return readdirSync(dir)
    .filter((name) => /\.(sh|toml|json)$/.test(name))
    .sort()
    .map((name) => readConfig(`${CONFIG_DIR}/${name}`, readFileSync(path.join(dir, name), "utf8")));
}

/** A config with the checkout's absolute path filled in. */
export function materialize(config, repoRoot = REPO_ROOT) {
  const fill = (value) => value.replaceAll("${workspaceFolder}", repoRoot).replaceAll("$PWD", repoRoot).replaceAll(PLACEHOLDER, repoRoot);
  return { ...config, command: fill(config.command), args: config.args.map(fill) };
}

/** The one-click install links for Cursor and VS Code, for this checkout. */
export function installLinks(repoRoot = REPO_ROOT) {
  const configs = readConfigs(repoRoot);
  const pick = (client) => {
    const found = configs.find((config) => config.client === client);
    if (!found) throw new Error(`${CONFIG_DIR}/${client}.json is missing`);
    return materialize(found, repoRoot);
  };
  const cursor = pick("cursor");
  const vscode = pick("vscode");
  const cursorConfig = Buffer.from(JSON.stringify({ command: cursor.command, args: cursor.args })).toString("base64");
  const vscodeConfig = encodeURIComponent(JSON.stringify({ name: SERVER_NAME, type: "stdio", command: vscode.command, args: vscode.args }));
  return {
    cursor: `cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER_NAME}&config=${cursorConfig}`,
    vscode: `vscode:mcp/install?${vscodeConfig}`,
    vscodeInsiders: `vscode-insiders:mcp/install?${vscodeConfig}`
  };
}
