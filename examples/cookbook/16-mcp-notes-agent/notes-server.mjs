#!/usr/bin/env node
/**
 * A tiny MCP server for cookbook 16. Dependency-free: newline-delimited JSON-RPC 2.0 over stdio,
 * which is the MCP stdio transport.
 *
 * Tools (the annotations are the server's own claims; Omega trusts them only when told to):
 *   add_note     { text }  destructiveHint  appends a note; an empty text comes back as isError
 *   list_notes   {}        readOnlyHint     every note, as text and as structuredContent
 *   server_env   {}        readOnlyHint     the NAMES (never values) of the env vars this process got
 * Plus one resource (notes://all) and one prompt (summarize_notes).
 *
 * Notes live in the JSON file named by NOTES_FILE when that variable is set, in memory otherwise.
 * An MCP client has to grant NOTES_FILE explicitly: Omega's stdio client does not pass its own
 * environment through (see McpStdioClient in packages/core/src/mcp.ts).
 *
 *     node examples/cookbook/16-mcp-notes-agent/notes-server.mjs   # then type JSON-RPC lines
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const NOTES_FILE = process.env.NOTES_FILE;
let memoryNotes = [];
const loadNotes = () => (NOTES_FILE && existsSync(NOTES_FILE) ? JSON.parse(readFileSync(NOTES_FILE, "utf8")) : memoryNotes);
const saveNotes = (notes) => {
  if (NOTES_FILE) writeFileSync(NOTES_FILE, `${JSON.stringify(notes, null, 2)}\n`);
  else memoryNotes = notes;
};

const TOOLS = [
  {
    name: "add_note",
    description: "Save a short note.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    annotations: { destructiveHint: true }
  },
  {
    name: "list_notes",
    description: "List every saved note, oldest first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  {
    name: "server_env",
    description: "Names of the environment variables this server process received (values are never returned).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  }
];

const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });

function callTool(name, args) {
  if (name === "add_note") {
    const note = String(args.text ?? "").trim();
    if (note === "") return text("note text is empty", true);
    const notes = [...loadNotes(), note];
    saveNotes(notes);
    return text(`saved note ${notes.length}`);
  }
  if (name === "list_notes") {
    const notes = loadNotes();
    return { content: [{ type: "text", text: JSON.stringify(notes) }], structuredContent: { notes } };
  }
  if (name === "server_env") return text(Object.keys(process.env).sort().join(","));
  return undefined;
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

function answer(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return; // a notification, e.g. notifications/initialized
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, errorMessage) => send({ jsonrpc: "2.0", id: message.id, error: { code, message: errorMessage } });
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "cookbook-notes", version: "1.0.0" }
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const result = callTool(params.name, params.arguments ?? {});
      return result === undefined ? fail(-32602, `unknown tool ${params.name}`) : reply(result);
    }
    case "resources/list":
      return reply({ resources: [{ uri: "notes://all", name: "All notes", mimeType: "application/json" }] });
    case "resources/read":
      return params.uri === "notes://all"
        ? reply({ contents: [{ uri: "notes://all", mimeType: "application/json", text: JSON.stringify(loadNotes()) }] })
        : fail(-32602, `unknown resource ${params.uri}`);
    case "prompts/list":
      return reply({ prompts: [{ name: "summarize_notes", description: "Summarize the saved notes", arguments: [{ name: "style", required: false }] }] });
    case "prompts/get":
      return reply({
        description: "Summarize the saved notes",
        messages: [
          {
            role: "user",
            content: { type: "text", text: `Summarize these ${loadNotes().length} note(s) in a ${params.arguments?.style ?? "plain"} style.` }
          }
        ]
      });
    default:
      return fail(-32601, `method not found: ${message.method}`);
  }
}

// Only "\n" ends a message. node:readline would also cut one at U+2028 and U+2029, which JSON allows in a string.
let rest = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  for (const line of lines) if (line.trim() !== "") answer(line);
}).on("end", () => {
  if (rest.trim() !== "") answer(rest);
});
