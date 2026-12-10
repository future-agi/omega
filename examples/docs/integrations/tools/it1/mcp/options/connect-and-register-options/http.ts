// ConnectAndRegisterOptions: `authToken`, `headers`, `fetch` and `requestTimeoutMs` go to the HTTP
// client the call builds for a server whose transport is "http".
import { connectAndRegisterMcpServer, ToolRegistry } from "@omega/core";

export async function main(url: string, token: string) {
  const sent: string[] = [];
  const traced: typeof fetch = (input, init) => {
    sent.push((JSON.parse(String(init?.body)) as { method: string }).method);
    return fetch(input, init);
  };
  const mounted = await connectAndRegisterMcpServer("notes-remote", new ToolRegistry(), {
    allowlist: [
      {
        id: "notes-remote",
        name: "Team notes (remote)",
        description: "Save and list short notes over HTTP.",
        transport: "http",
        url // (1)
      }
    ],
    authToken: token, // (2)
    headers: { "x-tenant": "acme" }, // (3) untrusted tools: a run needs approval
    fetch: traced, // (4)
    requestTimeoutMs: 10_000
  });
  console.log(`registered: ${mounted.toolNames.join(", ")}`);
  console.log(`sent: ${sent.join(", ")}`);
  return { mounted, sent };
}

if (process.argv[1] === import.meta.filename) {
  await main("http://127.0.0.1:8080/mcp", process.env.NOTES_MCP_TOKEN ?? "");
}
