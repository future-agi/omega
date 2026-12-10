// A real third-party MCP server: the official `everything` reference server, which exercises every
// part of the protocol. Omega starts it with npx, lists and calls its tools, reads a resource, and
// renders a prompt. The repository pins the same version as a dev dependency, so CI runs it offline.
import { McpStdioClient } from "@omega/core";

export const EVERYTHING = ["-y", "@modelcontextprotocol/server-everything@2026.8.31", "stdio"];

export async function main() {
  const client = new McpStdioClient({ command: "npx", args: EVERYTHING, requestTimeoutMs: 60_000 }); // (1)
  try {
    const tools = await client.listTools(); // (2)
    console.log(`tools: ${tools.length}, including ${tools.slice(0, 3).map((entry) => entry.name).join(", ")}`);

    const echo = await client.callTool("echo", { message: "hello from Omega" }); // (3)
    const sum = await client.callTool("get-sum", { a: 2, b: 3 });
    console.log(`echo -> ${text(echo.content)}`);
    console.log(`get-sum -> ${text(sum.content)}`);

    const bad = await client.callTool("get-sum", { a: "two", b: 3 }); // (4)
    console.log(`bad get-sum -> isError ${bad.isError}`);

    const resources = await client.listResources(); // (5)
    const first = await client.readResource(resources[0]!.uri);
    console.log(`resources: ${resources.length}; ${resources[0]!.uri} starts "${first.contents[0]?.text?.split("\n")[0]}"`);

    const prompt = await client.getPrompt("args-prompt", { city: "Lisbon" }); // (6)
    console.log(`args-prompt -> ${JSON.stringify(prompt.messages[0]?.content)}`);
    return { tools, echo, sum, bad, resources, first, prompt };
  } finally {
    await client.close(); // (7)
  }
}

function text(content: unknown): string {
  return (content as Array<{ text: string }>)[0]!.text;
}

if (process.argv[1] === import.meta.filename) await main();
