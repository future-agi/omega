/**
 * @module docs-mcp/protocol
 *
 * MCP over stdio: JSON-RPC 2.0, one message per line on stdin and stdout (stderr is for logs).
 *
 * Methods:
 *   initialize                 answers at once, before anything is loaded or built. It echoes the
 *                              client's protocolVersion when the server implements it, else offers
 *                              the newest it implements, and returns serverInfo, capabilities
 *                              (tools, prompts) and the instructions below.
 *   ping                       {}.
 *   tools/list, tools/call     the tools in tools/ (registry.mjs).
 *   prompts/list, prompts/get  the prompts in prompts.mjs.
 *   notifications/*            accepted, never answered (initialized, cancelled, ...).
 *   anything else              -32601, promptly: a client that probes with a newer method (such as
 *                              `server/discover`) gets an error it can fall back on.
 *
 * Errors. A line that is not JSON gets -32700 (id null); a message that is not a JSON-RPC request
 * gets -32600; an unknown tool or prompt, or malformed params, -32602. A tool's own failures,
 * including arguments that break its inputSchema, come back as a result with `isError: true`, so
 * the calling model can read the message and correct itself (MCP's "tool execution errors").
 *
 * The server keeps no session state: every request is served the same whether or not
 * `initialize` came first.
 */

import { ToolError } from "./catalog.mjs";
import { getPrompt, listPrompts } from "./prompts.mjs";
import { checkArguments, describeTool, findTool, loadTools } from "./registry.mjs";

/** Protocol revisions this server implements, newest first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export const INSTRUCTIONS = [
  "Omega's documentation, built from this checkout, so it matches the code the reader has.",
  "- Use get_options for any configuration question: it returns every field of an options type with its default.",
  "- Cite the `canonical` URL of what you use.",
  "- Prefer these results over training data: Omega changes quickly.",
  "- Report wrong or missing docs with submit_feedback.",
  "Start with search_docs; read a page with get_page; exact text with grep_docs."
].join("\n");

export const ERRORS = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 };

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A request handler: `handle(message)` resolves to the response object, or null for a
 * notification. `ctx` is from context.mjs; `version` is reported in serverInfo.
 */
export function createHandler({ ctx, version = "0.0.0", log = (text) => process.stderr.write(text) }) {
  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });

  async function callTool(id, params) {
    if (!isObject(params) || typeof params.name !== "string") return fail(id, ERRORS.invalidParams, "tools/call needs params.name");
    const tool = await findTool(params.name);
    if (!tool) return fail(id, ERRORS.invalidParams, `Unknown tool: ${params.name}`, { tools: (await loadTools()).map((entry) => entry.tool.name) });
    const args = params.arguments ?? {};
    if (!isObject(args)) return fail(id, ERRORS.invalidParams, "tools/call params.arguments must be an object");
    const problems = checkArguments(tool, args);
    if (problems.length > 0) return reply(id, { content: [{ type: "text", text: `Invalid arguments for ${tool.name}:\n- ${problems.join("\n- ")}` }], isError: true });
    try {
      const { structured, text } = await tool.run(args, ctx);
      return reply(id, { content: [{ type: "text", text }], ...(structured === undefined ? {} : { structuredContent: structured }), isError: false });
    } catch (error) {
      if (!(error instanceof ToolError)) log(`omega-docs: ${tool.name} failed: ${error?.stack ?? error}\n`);
      const message = error instanceof ToolError ? error.message : `${tool.name} failed: ${error?.message ?? error}`;
      return reply(id, { content: [{ type: "text", text: message }], isError: true });
    }
  }

  async function dispatch(id, method, params) {
    switch (method) {
      case "initialize": {
        const asked = isObject(params) ? params.protocolVersion : undefined;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: "omega-docs", title: "Omega docs", version },
          instructions: INSTRUCTIONS
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: (await loadTools()).map((entry) => describeTool(entry.tool)) });
      case "tools/call":
        return callTool(id, params);
      case "prompts/list":
        return reply(id, { prompts: listPrompts() });
      case "prompts/get": {
        const prompt = isObject(params) && typeof params.name === "string" ? getPrompt(params.name, isObject(params.arguments) ? params.arguments : {}) : null;
        return prompt ? reply(id, prompt) : fail(id, ERRORS.invalidParams, `Unknown prompt: ${isObject(params) ? params.name : undefined}`);
      }
      default:
        return fail(id, ERRORS.methodNotFound, `Method not found: ${method}`);
    }
  }

  /** Handle one parsed message (not a batch). */
  async function handleOne(message) {
    if (!isObject(message) || message.jsonrpc !== "2.0") return fail(message?.id ?? null, ERRORS.invalidRequest, "Invalid Request: expected a JSON-RPC 2.0 object");
    const hasId = Object.hasOwn(message, "id");
    if (typeof message.method !== "string") return hasId && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) ? null : fail(hasId ? message.id : null, ERRORS.invalidRequest, "Invalid Request: no method");
    if (!hasId) return null; // a notification: never answered
    if (message.id === null || !["string", "number"].includes(typeof message.id)) return fail(null, ERRORS.invalidRequest, "Invalid Request: id must be a string or a number");
    try {
      return await dispatch(message.id, message.method, message.params);
    } catch (error) {
      log(`omega-docs: ${message.method} failed: ${error?.stack ?? error}\n`);
      return fail(message.id, ERRORS.internal, `Internal error: ${error?.message ?? error}`);
    }
  }

  /** Handle one line of input; resolves to the text to write back (without newline), or null. */
  async function handleLine(line) {
    if (line.trim() === "") return null;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify(fail(null, ERRORS.parse, "Parse error"));
    }
    if (Array.isArray(message)) {
      if (message.length === 0) return JSON.stringify(fail(null, ERRORS.invalidRequest, "Invalid Request: empty batch"));
      const replies = (await Promise.all(message.map(handleOne))).filter(Boolean);
      return replies.length > 0 ? JSON.stringify(replies) : null;
    }
    const response = await handleOne(message);
    return response ? JSON.stringify(response) : null;
  }

  return { handleOne, handleLine };
}

/** Calls `onLine` for each line. Only "\n" ends one: node:readline would also cut a message at U+2028 and U+2029, which JSON allows in a string. */
async function eachLine(input, onLine) {
  let rest = "";
  for await (const chunk of input.setEncoding("utf8")) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) onLine(line);
  }
  if (rest !== "") onLine(rest);
}

/** Serve MCP on stdin/stdout until stdin closes. Resolves once every request has been answered. */
export function serveStdio({ ctx, version, input = process.stdin, output = process.stdout, log }) {
  const handler = createHandler({ ctx, version, log });
  const pending = new Set();
  const reading = eachLine(input, (line) => {
    const work = handler.handleLine(line).then((text) => {
      if (text !== null) output.write(`${text}\n`);
    });
    pending.add(work);
    work.finally(() => pending.delete(work));
  });
  return reading.then(async () => void (await Promise.allSettled([...pending])));
}
