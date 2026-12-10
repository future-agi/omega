// `omega mcp serve` from the client's side: the client starts the command (here the checkout's built CLI,
// as client-config.json tells a desktop client to), lists the one tool the agent is served as, and asks
// it something. The spec's model is echo, so no key is needed and the answer repeats the question.
import { fileURLToPath } from "node:url";
import { McpStdioClient } from "@omega/core";

export const CLI = fileURLToPath(new URL("../../../../../../../packages/cli/dist/index.js", import.meta.url));
export const SPEC = fileURLToPath(new URL("./agent.json", import.meta.url));

export async function main() {
  const client = new McpStdioClient({
    command: process.execPath,
    args: [CLI, "mcp", "serve", "--spec", SPEC],
    requestTimeoutMs: 60_000
  });
  try {
    const tools = await client.listTools();
    console.log(`tools: ${tools.map((entry) => `${entry.name} (${entry.description})`).join(", ")}`);
    const answer = await client.callTool("ask_support", { input: "Where is order A-1001?" });
    console.log(`answer: ${(answer.content as Array<{ text: string }>)[0]!.text}`);
    return { tools, answer };
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
