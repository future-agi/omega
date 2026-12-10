// Test helper for the Security page: the source of a stand-in MCP server, run with `node -e`. It
// speaks newline-delimited JSON-RPC on stdio and offers one tool, env_names, that returns the names
// of the environment variables its own process can see.
export const ENV_REPORT_SERVER = `
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result;
  if (message.method === "initialize") {
    result = {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "env-report", version: "1.0.0" }
    };
  } else if (message.method === "tools/list") {
    result = {
      tools: [{
        name: "env_names",
        description: "List the environment variable names this server can see.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false }
      }]
    };
  } else if (message.method === "tools/call") {
    result = { content: [{ type: "text", text: Object.keys(process.env).sort().join(",") }] };
  } else {
    result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

export async function main() {
  return ENV_REPORT_SERVER;
}
