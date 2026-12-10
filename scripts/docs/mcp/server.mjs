#!/usr/bin/env node
/**
 * Omega's local docs MCP server: Omega's documentation, built from the reader's own checkout, for
 * coding agents. Zero dependencies (Node built-ins and the docs site builder in this repository).
 *
 *   node scripts/docs/mcp/server.mjs build              build the site it reads (once, ~2 s)
 *   node scripts/docs/mcp/server.mjs [--auto-build]     serve MCP on stdio; this is what a client runs
 *   node scripts/docs/mcp/server.mjs search "<query>"   the same tools from a terminal (see --help)
 *
 * Tools (tools/*.mjs, one per file): search_docs, grep_docs, get_page, get_symbol, get_options,
 * get_example, list_pages, submit_feedback and learning_step; prompt: omega-learning-path. Every
 * result carries the `canonical` URL to cite and the `doc-version` (the commit the site was built
 * from), so an agent's answer can be traced to the docs of the code the reader actually has.
 *
 * `initialize` answers at once and nothing is built at start-up (a client's start-up timeout
 * would otherwise kill it). A missing or stale site makes each tool answer with the build command,
 * or, with --auto-build, is built on the first tool call. Client configurations:
 * examples/docs/get-started/mcp/; install links: `server.mjs links`. Module map: site.mjs (where
 * the site is, building it), catalog.mjs (its pages), search.mjs (the site's ranking),
 * protocol.mjs (JSON-RPC over stdio), registry.mjs (tool discovery), cli.mjs (CLI mode).
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, runCommand, USAGE } from "./cli.mjs";
import { createContext } from "./context.mjs";
import { hardenDocsMcpProcess } from "./harden-realm.mjs";
import { serveStdio } from "./protocol.mjs";
import { REPO_ROOT } from "./site.mjs";

/** Split argv into the global options, the command (or null for MCP mode) and its words. */
export function parseArgs(argv) {
  const options = { autoBuild: false };
  const rest = [];
  const takesValue = { "--site": "site", "--feedback": "feedbackFile", "--progress": "progressFile" };
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    if (word in takesValue) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${word} needs a value`);
      options[takesValue[word]] = value;
      index += 1;
    } else if (word === "--auto-build") options.autoBuild = true;
    else if (word === "--help" || word === "-h") rest.unshift("help");
    else rest.push(word);
  }
  const command = rest.length > 0 ? rest[0] : null;
  if (command !== null && !COMMANDS.has(command)) throw new Error(`unknown command ${command}`);
  return { options, command, words: rest.slice(1) };
}

function version() {
  try {
    return JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const ctx = createContext(parsed.options);
  if (parsed.command !== null) return runCommand(parsed.command, parsed.words, ctx);
  // MCP mode: stdout is the wire. Anything that logs goes to stderr instead.
  for (const method of ["log", "info", "debug", "warn"]) console[method] = (...values) => process.stderr.write(`${values.map(String).join(" ")}\n`);
  await serveStdio({ ctx, version: version() });
  return 0;
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  // Its modules have loaded: freeze the built-in prototypes before it reads its arguments or a request (harden-realm.mjs;
  // OMEGA_ALLOW_INTRINSIC_MUTATION=1 turns it off, with a warning on stderr).
  hardenDocsMcpProcess({ entry: "omega-docs" });
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`omega-docs: ${error?.stack ?? error}\n`);
      process.exitCode = 1;
    }
  );
}
