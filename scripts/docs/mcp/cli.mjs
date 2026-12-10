/**
 * @module docs-mcp/cli
 *
 * CLI mode of `node scripts/docs/mcp/server.mjs <command>`: the same tools, printed to the
 * terminal, plus the commands that set the server up.
 *
 *   build [--base-url <url>] [--repo-public]   build (or rebuild) the site the server reads, stamped with HEAD
 *   status                                     where the site is, which commit it was built from, and whether it is current
 *   search <query...> [--limit n] [--tab t]    search_docs
 *   page <path> [--from n] [--lines n]         get_page
 *   options <Type>                             get_options
 *   symbol <name>                              get_symbol
 *   call <tool> '<json arguments>'             any tool; prints its structured result as JSON
 *   links                                      one-click install links (Cursor, VS Code) and the filled-in server command
 *   tools-json                                 the tool list, as written to api/mcp-tools.json
 *
 * Exit codes: 0 done; 1 the tool reported an error (the message is printed); 2 usage.
 */

import { ToolError } from "./catalog.mjs";
import { installLinks, materialize, readConfigs } from "./links.mjs";
import { checkArguments, findTool, toolManifest } from "./registry.mjs";
import { buildSite } from "./site.mjs";

export const USAGE = `Omega docs MCP server.

  node scripts/docs/mcp/server.mjs [--site <dir>] [--auto-build]      serve MCP on stdio (what clients run)
  node scripts/docs/mcp/server.mjs build [--base-url <url>] [--repo-public]
  node scripts/docs/mcp/server.mjs status
  node scripts/docs/mcp/server.mjs search <query...> [--limit <n>] [--tab <tab>]
  node scripts/docs/mcp/server.mjs page <path> [--from <line>] [--lines <n>]
  node scripts/docs/mcp/server.mjs options <Type>
  node scripts/docs/mcp/server.mjs symbol <name>
  node scripts/docs/mcp/server.mjs call <tool> '<json arguments>'
  node scripts/docs/mcp/server.mjs links
  node scripts/docs/mcp/server.mjs tools-json

Options for every mode:
  --site <dir>        the built site (default $OMEGA_DOCS_SITE, else <repo>/.omega/docs-site)
  --auto-build        build the site on the first tool call when it is missing or stale
  --feedback <file>   where submit_feedback appends (default <repo>/.omega/docs-feedback.jsonl)
  --progress <file>   where learning_step records progress (default <repo>/.omega/learn-progress.json)
`;

export const COMMANDS = new Set(["build", "status", "search", "page", "options", "symbol", "call", "links", "tools-json", "help"]);

class UsageError extends Error {}

/** Take `--flag value` out of `words`; returns the value or undefined. */
function take(words, flag) {
  const at = words.indexOf(flag);
  if (at < 0) return undefined;
  const value = words[at + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
  words.splice(at, 2);
  return value;
}

function integer(value, flag) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new UsageError(`${flag} needs a whole number`);
  return Number(value);
}

async function runTool(ctx, name, args, write, { json = false } = {}) {
  const tool = await findTool(name);
  if (!tool) throw new UsageError(`no tool named ${name}`);
  const problems = checkArguments(tool, args);
  if (problems.length > 0) throw new UsageError(`invalid arguments for ${name}:\n- ${problems.join("\n- ")}`);
  const { structured, text } = await tool.run(args, ctx);
  write(`${json ? JSON.stringify(structured, null, 2) : text}\n`);
  return 0;
}

/**
 * Run one CLI command. `words` are the arguments after the command name.
 * @returns {Promise<number>} the exit code
 */
export async function runCommand(command, words, ctx, { write = (text) => process.stdout.write(text), warn = (text) => process.stderr.write(text), buildOptions = {} } = {}) {
  try {
    switch (command) {
      case "help":
        write(USAGE);
        return 0;
      case "build": {
        const baseUrl = take(words, "--base-url") ?? "";
        const repoPublic = words.includes("--repo-public");
        const stamp = await buildSite({ dir: ctx.siteDir, repoRoot: ctx.repoRoot, baseUrl, repoPublic, manifest: toolManifest, log: warn, ...buildOptions });
        write(`docs site built at ${ctx.siteDir} (doc-version ${stamp["doc-version"]})\n`);
        return 0;
      }
      case "status": {
        const state = ctx.inspect();
        write(`${JSON.stringify({ site: state.dir, built: state.exists, "doc-version": state.stamp?.docVersion ?? null, head: state.head, current: state.fresh, problem: state.problem }, null, 2)}\n`);
        return state.fresh ? 0 : 1;
      }
      case "search": {
        const limit = integer(take(words, "--limit"), "--limit");
        const tab = take(words, "--tab");
        if (words.length === 0) throw new UsageError("search needs a query");
        return await runTool(ctx, "search_docs", { query: words.join(" "), ...(limit ? { limit } : {}), ...(tab ? { tab } : {}) }, write);
      }
      case "page": {
        const from = integer(take(words, "--from"), "--from");
        const lines = integer(take(words, "--lines"), "--lines");
        if (words.length !== 1) throw new UsageError("page needs one path");
        return await runTool(ctx, "get_page", { path: words[0], ...(from ? { from_line: from } : {}), ...(lines ? { lines } : {}) }, write);
      }
      case "options":
      case "symbol":
        if (words.length !== 1) throw new UsageError(`${command} needs one name`);
        return await runTool(ctx, command === "options" ? "get_options" : "get_symbol", command === "options" ? { type: words[0] } : { name: words[0] }, write);
      case "call": {
        const [name, json = "{}"] = words;
        if (!name) throw new UsageError("call needs a tool name");
        let args;
        try {
          args = JSON.parse(json);
        } catch {
          throw new UsageError("call's arguments must be one JSON object");
        }
        return await runTool(ctx, name, args, write, { json: true });
      }
      case "links": {
        const links = installLinks(ctx.repoRoot);
        const claude = materialize(readConfigs(ctx.repoRoot).find((config) => config.client === "claude-code"), ctx.repoRoot);
        write(
          [
            "Install the Omega docs MCP server (paths filled in for this checkout):",
            "",
            `Cursor:          ${links.cursor}`,
            `VS Code:         ${links.vscode}`,
            `VS Code Insiders: ${links.vscodeInsiders}`,
            "",
            `Any client, as a command: ${[claude.command, ...claude.args].map((word) => (/\s/.test(word) ? JSON.stringify(word) : word)).join(" ")}`,
            ""
          ].join("\n")
        );
        return 0;
      }
      case "tools-json":
        write(`${JSON.stringify(await toolManifest(), null, 2)}\n`);
        return 0;
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      warn(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof ToolError) {
      warn(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
