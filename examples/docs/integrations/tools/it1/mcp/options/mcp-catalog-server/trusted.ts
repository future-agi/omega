// McpCatalogServer: `trusted` decides whether the server's read-only hints count when its tools are
// registered; `auth`, `hosted` and `tags` describe the server and change nothing about the connection.
import { connectAndRegisterMcpServer, ToolRegistry, type McpCatalogServer } from "@omega/core";

function notesEntry(url: string, trusted: boolean): McpCatalogServer {
  return {
    id: "notes",
    name: "Team notes",
    description: "Save and list short notes over HTTP.",
    transport: "http",
    url,
    trusted, // (1) untrusted tools ask for approval
    auth: "api_key", // (2)
    hosted: true,
    tags: ["notes", "internal"]
  };
}

export async function main(url: string) {
  const mounts = [];
  for (const trusted of [false, true]) {
    const mounted = await connectAndRegisterMcpServer("notes", new ToolRegistry(), {
      allowlist: [notesEntry(url, trusted)] // (3)
    });
    const risks = mounted.tools.map((tool) => `${tool.name} ${tool.annotations?.risk}`);
    console.log(`trusted=${trusted}: ${risks.join(", ")}`);
    mounts.push(mounted);
  }
  return mounts;
}

// Run directly (the page's output block), it starts the local notes server from http-server.ts.
if (process.argv[1] === import.meta.filename) {
  const { startNotesHttpServer } = await import("../../http-server.ts");
  const server = await startNotesHttpServer();
  try {
    await main(server.url);
  } finally {
    await server.close();
  }
}
