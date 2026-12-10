/**
 * @module docs-mcp/registry
 *
 * The tools, discovered from `tools/` the way the site builder discovers its modules (its own
 * `lib/discover.mjs`): every `tools/*.mjs` except `_` helpers and tests exports `tool`, so a new
 * tool is a new file and nothing else changes. Each module's contract is checked when it loads:
 * a unique MCP-safe name, a description, schemas in the subset ../schema.mjs checks, an
 * annotations object with a boolean `readOnlyHint`, and a `run` function.
 *
 * `toolManifest()` is `api/mcp-tools.json`: name, title, description, inputSchema, outputSchema
 * and annotations of every tool, so a host or catalog can list the tools without starting the
 * server. `server.mjs build` writes it into the site; `server.mjs tools-json` prints it.
 */

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertSupported, validate } from "./schema.mjs";

const TOOLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "tools");
const DISCOVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "public-docs", "site", "lib", "discover.mjs");

let loaded = null;

function checkContract(tool, file) {
  const where = `scripts/docs/mcp/${file}`;
  if (!tool || typeof tool !== "object") throw new Error(`${where}: export const tool = { name, description, inputSchema, annotations, run }`);
  if (typeof tool.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(tool.name)) throw new Error(`${where}: tool.name must be snake_case ASCII`);
  if (typeof tool.description !== "string" || tool.description.length < 20) throw new Error(`${where}: tool.description is missing`);
  if (typeof tool.run !== "function") throw new Error(`${where}: tool.run must be a function`);
  if (typeof tool.annotations?.readOnlyHint !== "boolean") throw new Error(`${where}: tool.annotations.readOnlyHint must be true or false`);
  if (tool.inputSchema?.type !== "object") throw new Error(`${where}: tool.inputSchema must be an object schema`);
  assertSupported(tool.inputSchema, `${where} inputSchema`);
  if (tool.outputSchema !== undefined) assertSupported(tool.outputSchema, `${where} outputSchema`);
}

/** Every tool, in file-name order: `[{ file, tool }]`. */
export async function loadTools() {
  if (loaded) return loaded;
  const { discover } = await import(pathToFileURL(DISCOVER).href);
  const found = await discover(TOOLS_DIR, "tool");
  const names = new Map();
  for (const { file, value } of found) {
    checkContract(value, file);
    if (names.has(value.name)) throw new Error(`two tools are named ${value.name}: ${names.get(value.name)} and ${file}`);
    names.set(value.name, file);
  }
  loaded = found.map(({ file, value }) => ({ file, tool: value }));
  return loaded;
}

/** The MCP descriptor of a tool (what `tools/list` returns for it). */
export function describeTool(tool) {
  return {
    name: tool.name,
    title: tool.title ?? tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    annotations: { title: tool.title ?? tool.name, ...tool.annotations }
  };
}

/** The content of `api/mcp-tools.json`. */
export async function toolManifest() {
  const tools = await loadTools();
  return {
    server: "omega-docs",
    transport: "stdio",
    command: "node scripts/docs/mcp/server.mjs",
    about: "The tools of Omega's local docs MCP server. Start it from an Omega checkout; setup: get-started/coding-agents.",
    tools: tools.map(({ tool }) => describeTool(tool))
  };
}

/** Find a tool by name, or undefined. */
export async function findTool(name) {
  return (await loadTools()).find((entry) => entry.tool.name === name)?.tool;
}

/** The problems with `args` for this tool (empty when they conform to its inputSchema). */
export function checkArguments(tool, args) {
  return validate(args, tool.inputSchema, "arguments");
}
