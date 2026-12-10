// McpStdioClientOptions: `protocolVersion` and `clientInfo` are what the client announces in
// `initialize`; `stderr` receives what the server writes to its standard error.
import { McpStdioClient } from "@omega/core";
import { RECORDING_SERVER } from "../../recording-server.ts";

export async function main() {
  const serverLog: string[] = [];
  const client = new McpStdioClient({
    command: process.execPath,
    args: ["-e", RECORDING_SERVER], // (1)
    protocolVersion: "2025-03-26", // (2)
    clientInfo: { name: "billing-agent", version: "2.1.0" }, // (3)
    stderr: (chunk) => serverLog.push(chunk) // (4)
  });
  try {
    await client.listTools();
    // Standard error is a separate pipe, so its last lines can land after the reply.
    const logged = () => serverLog.join("").includes('"tools/list"');
    for (let waited = 0; !logged() && waited < 2_000; waited += 20) { // (5)
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    await client.close();
  }
  return serverLog.join("").trim().split("\n");
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
