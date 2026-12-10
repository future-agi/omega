/**
 * Cookbook 16: an agent that uses a local MCP server's tools, with approvals on every call.
 *
 * notes-server.mjs (in this folder) is a real MCP server on stdio. The recipe:
 *   1. talks to it directly with McpStdioClient (tools, a resource, a prompt);
 *   2. mounts it through connectAndRegisterMcpServer, which refuses any server that is not in the
 *      curated catalog or your allowlist, and imports its tools as Omega tools named notes_*;
 *   3. runs an agent that saves a note and lists the notes. The server is untrusted by default, so
 *      every imported tool asks the approver first, even the read-only one;
 *   4. registers the same server with the CLI (`omega mcp add`, `get`, `test`) under a temp HOME.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_VERTEX=1 it runs on Gemini
 * through Vertex AI, capped at three model calls.
 *
 *     node examples/cookbook/16-mcp-notes-agent/index.mjs
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryTraceSink, McpStdioClient, ToolRegistry, connectAndRegisterMcpServer, createOmega } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted } from "@omega/core/testing";

export const SERVER = fileURLToPath(new URL("./notes-server.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

// 1. A client for the server. The child process gets a minimal environment (PATH, HOME, TMPDIR,
//    LANG and a few Windows keys) plus what you pass in `env`. Nothing else from this process leaks.
export function openNotesClient({ notesFile }) {
  return new McpStdioClient({
    command: process.execPath,
    args: [SERVER],
    env: { NOTES_FILE: notesFile },
    requestTimeoutMs: 10_000
  });
}

export async function inspectNotesServer(client) {
  const tools = await client.listTools();
  const resources = await client.listResources();
  const allNotes = await client.readResource("notes://all");
  const prompts = await client.listPrompts();
  const prompt = await client.getPrompt("summarize_notes", { style: "terse" });
  return {
    tools: tools.map((item) => item.name),
    resources: resources.map((item) => item.uri),
    notesResource: allNotes.contents[0].text,
    prompts: prompts.map((item) => item.name),
    promptText: prompt.messages[0].content.text
  };
}

// 2. Mount the server. Only an id in the curated catalog or in `allowlist` may connect; anything else
//    throws McpServerNotAllowedError before a process is spawned. `trusted` decides whether the
//    server's readOnlyHint/destructiveHint annotations are believed. Untrusted (the default), every
//    imported tool is risk "high" with approval "on-risk".
export function notesServerDescriptor({ trusted = false } = {}) {
  return {
    id: "notes",
    name: "Cookbook notes",
    description: "Local notes server over stdio",
    transport: "stdio",
    command: process.execPath,
    args: [SERVER],
    trusted
  };
}

export async function mountNotesServer({ notesFile, trusted = false, registry = new ToolRegistry() }) {
  return connectAndRegisterMcpServer("notes", registry, {
    allowlist: [notesServerDescriptor({ trusted })],
    namespace: "notes_",
    env: { NOTES_FILE: notesFile },
    requestTimeoutMs: 10_000
  });
}

// 3. The scripted model: save a note and list the notes in one turn, then answer from the list.
export const NOTE = "Ship the MCP cookbook on Friday";
export const SCRIPTED_TURNS = [
  {
    content: "",
    toolCalls: [
      { id: "call_add", name: "notes_add_note", arguments: { text: NOTE } },
      { id: "call_list", name: "notes_list_notes", arguments: {} }
    ]
  },
  (request) => {
    const listed = lastToolOutputs(request).find((item) => item.name === "notes_list_notes").output;
    const notes = listed.structuredContent?.notes ?? [];
    return `Saved. You have ${notes.length} note(s): ${notes.join("; ")}.`;
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-notes", turns: SCRIPTED_TURNS }, maxCalls: 3 });
}

// 4. The agent. The approver sees every call to a gated tool before it reaches the server; this one
//    records the request and approves it. Leave approveTool out and every gated call is denied.
export function recordingApprover(log) {
  return (request) => {
    log.push({ toolName: request.toolName, arguments: request.arguments, risk: request.risk });
    return { approved: true, reviewerId: "cookbook-operator" };
  };
}

export async function runNotesAgent({
  model = createModel(),
  notesFile = join(tempDir("omega-cookbook-16-"), "notes.json"),
  trusted = false,
  approveTool,
  question = `Save the note "${NOTE}", then tell me every note I have.`,
  maxTurns
} = {}) {
  const mounted = await mountNotesServer({ notesFile, trusted });
  const trace = new InMemoryTraceSink();
  try {
    const app = createOmega({
      providers: [model],
      tools: mounted.tools,
      trace,
      ...(approveTool !== undefined ? { approveTool } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      agents: [
        {
          id: "notes-agent",
          name: "Notes agent",
          instructions: "You manage the user's notes with the notes_* tools. Call every tool you need in one turn, then answer in one sentence.",
          model: model.id,
          tools: [...mounted.toolNames]
        }
      ],
      defaultAgent: "notes-agent"
    });
    const output = await app.run(question);
    return { output, mounted, notesFile, events: trace.events };
  } finally {
    await mounted.client.close();
  }
}

// 5. The same server through the CLI, with a throwaway HOME so your real ~/.omega is never touched.
//    `add` writes $HOME/.omega/config.json (user scope); `get` masks env values; `test` connects,
//    lists the tools and stops the server.
export function registerWithCli({ notesFile, home = tempDir("omega-cookbook-16-home-") }) {
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_HOME;
  delete env.OMEGA_PROFILE;
  const omega = (...args) => {
    const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  const add = omega("mcp", "add", "notes", process.execPath, SERVER, "--env", `NOTES_FILE=${notesFile}`);
  const get = omega("mcp", "get", "notes", "--json");
  const probe = omega("mcp", "test", "notes", "--json");
  return { home, add, get, probe };
}

if (isMain(import.meta.url)) {
  const notesFile = join(tempDir("omega-cookbook-16-"), "notes.json");

  const client = openNotesClient({ notesFile });
  try {
    const seen = await inspectNotesServer(client);
    console.log("server tools:", seen.tools.join(", "));
    console.log("resource notes://all:", seen.notesResource);
    console.log("prompt summarize_notes:", seen.promptText);
  } finally {
    await client.close();
  }

  const approvals = [];
  const { output } = await runNotesAgent({ notesFile, approveTool: recordingApprover(approvals), ...(isLive() ? { maxTurns: 1 } : {}) });
  console.log("approvals asked:", approvals.map((item) => item.toolName).join(", "));
  for (const call of output.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} ->`, call.ok ? JSON.stringify(call.content) : call.error);
  }
  console.log("answer:", output.content);

  const cli = registerWithCli({ notesFile });
  console.log(`omega mcp add -> exit ${cli.add.status}: ${cli.add.stdout.trim()}`);
  console.log(`omega mcp get --json -> env ${JSON.stringify(JSON.parse(cli.get.stdout).server.env)}`);
  const probe = JSON.parse(cli.probe.stdout);
  console.log(`omega mcp test --json -> connected=${probe.connected} tools=${probe.toolNames.join(",")}`);
}
