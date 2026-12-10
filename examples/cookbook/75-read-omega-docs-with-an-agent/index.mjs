/**
 * Cookbook 75: an Omega agent that answers from Omega's own docs, through the local docs MCP
 * server.
 *
 * scripts/docs/mcp/server.mjs serves the docs built from this checkout over MCP (stdio).
 * The recipe:
 *   1. builds the docs site the server reads, into a temporary directory;
 *   2. mounts the server through connectAndRegisterMcpServer, allowlisted, as tools named docs_*;
 *   3. wires an approver that lets only the two read-only tools through (docs_search_docs and
 *      docs_get_page): the server is untrusted, so every call asks, and anything else is denied;
 *   4. runs an agent that searches, reads the page the search found, and answers with the page's
 *      canonical URL. Each tool result carries that URL and the commit the docs were built from.
 *
 * Keyless by default (a scripted model plays the LLM, and its second and third turns are built
 * from the tool results it received). With OMEGA_LIVE_VERTEX=1 it runs on Gemini through
 * Vertex AI, capped at six model calls.
 *
 *     node examples/cookbook/75-read-omega-docs-with-an-agent/index.mjs
 */
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryTraceSink, ToolRegistry, connectAndRegisterMcpServer, createOmega } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const SERVER_URL = new URL("../../../scripts/docs/mcp/server.mjs", import.meta.url);
export const DOCS_SERVER = fileURLToPath(SERVER_URL);

// 1. Build the docs site the server reads, stamped with the commit it was built from.
//    Readers run `node scripts/docs/mcp/server.mjs build` once; it writes .omega/docs-site.
export function buildDocs(site = join(tempDir("omega-cookbook-75-"), "docs-site")) {
  const args = [DOCS_SERVER, "--site", site, "build"];
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 180_000 });
  if (run.status !== 0) throw new Error(`the docs build failed:\n${run.stderr}`);
  return site;
}

// 2. Mount the server. Only an id in the curated catalog or in `allowlist` may connect. The
//    server is not marked trusted, so its tools are imported as risk "high" and every call
//    asks the approver.
export function docsServerDescriptor({ site, feedbackFile }) {
  const feedback = feedbackFile ? ["--feedback", feedbackFile] : [];
  return {
    id: "omega-docs",
    name: "Omega docs",
    description: "Omega's documentation, built from this checkout",
    transport: "stdio",
    command: process.execPath,
    args: [DOCS_SERVER, "--site", site, ...feedback]
  };
}

export async function mountDocs({ site, feedbackFile, registry = new ToolRegistry() }) {
  return connectAndRegisterMcpServer("omega-docs", registry, {
    allowlist: [docsServerDescriptor({ site, feedbackFile })],
    namespace: "docs_",
    requestTimeoutMs: 30_000
  });
}

// 3. The approver: the read-only docs tools are approved, everything else is denied.
export const READ_ONLY_DOCS_TOOLS = ["docs_search_docs", "docs_get_page"];

export function readOnlyDocsApprover(log) {
  return (request) => {
    const approved = READ_ONLY_DOCS_TOOLS.includes(request.toolName);
    log.push({ toolName: request.toolName, approved });
    if (approved) return { approved: true, reviewerId: "cookbook-75" };
    return { approved: false, reviewerId: "cookbook-75", reason: "read-only docs tools only" };
  };
}

// The scripted model searches, reads the top hit, then answers from what the page said, citing
// the canonical URL from the tool result. Turns 2 and 3 type nothing: both read the tool
// results the runtime just sent back.
export const QUESTION = "How do I stop Omega from fetching the models.dev catalog?";
const resultOf = (request, name) =>
  lastToolOutputs(request).find((item) => item.name === name)?.output ?? {};
const call = (id, name, args) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });

export const SCRIPTED_TURNS = [
  call("call_search", "docs_search_docs", { query: "stop fetching the models.dev catalog", limit: 3 }),
  (request) => {
    const top = resultOf(request, "docs_search_docs").structuredContent.hits[0];
    return call("call_page", "docs_get_page", { path: top.canonical, lines: 12 });
  },
  (request) => {
    const page = resultOf(request, "docs_get_page").structuredContent;
    const rows = page.text.split("\n");
    const row = rows.find((line) => /`OMEGA_\w+`/.test(line) && /models\.dev/.test(line)) ?? "";
    const variable = /`(OMEGA_\w+)`/.exec(row)?.[1] ?? "(not found)";
    return `Set ${variable}=1. Source: ${page.canonical}`;
  }
];

export function createModel() {
  const scripted = { id: "scripted-docs-reader", turns: SCRIPTED_TURNS };
  return liveOrScripted({ scripted, maxCalls: 6 });
}

// 4. The agent: the docs_* tools, the approver, and instructions to cite what it used.
export async function askTheDocs({ site, feedbackFile, model = createModel(), approvals = [],
  question = QUESTION }) {
  const mounted = await mountDocs({ site, feedbackFile });
  const trace = new InMemoryTraceSink();
  try {
    const app = createOmega({
      providers: [model],
      tools: mounted.tools,
      trace,
      approveTool: readOnlyDocsApprover(approvals),
      agents: [
        {
          id: "docs-reader",
          name: "Docs reader",
          instructions:
            "Answer from the docs_* tools only: call docs_search_docs once with just a short query (no filters), " +
            "then docs_get_page once for the top hit, then stop calling tools and answer in one sentence citing its canonical URL.",
          model: model.id,
          tools: [...mounted.toolNames]
        }
      ],
      defaultAgent: "docs-reader"
    });
    const output = await app.run(question);
    return { output, mounted, approvals, events: trace.events };
  } finally {
    await mounted.client.close();
  }
}

/** The commit this checkout is at: every docs tool result carries it as its doc-version. */
export function checkoutCommit() {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
}

if (isMain(import.meta.url)) {
  const site = buildDocs();
  const { output, approvals } = await askTheDocs({ site });
  const search = output.toolResults.find((result) => result.name === "docs_search_docs").content;
  const top = search.structuredContent.hits[0];
  const asked = approvals.map((item) => `${item.toolName}=${item.approved ? "approved" : "denied"}`);
  console.log("tools:", output.toolResults.map((result) => result.name).join(", "));
  console.log("approvals asked:", asked.join(", "));
  console.log("top hit:", `${top.breadcrumb} › ${top.title}`);
  console.log("doc-version matches HEAD:", search.structuredContent["doc-version"] === checkoutCommit());
  console.log("answer:", output.content);
}
