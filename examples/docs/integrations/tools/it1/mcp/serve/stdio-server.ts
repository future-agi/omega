// A stdio MCP server: an MCP client starts this file as a process and talks to it over standard input
// and output. Standard output carries only MCP messages, so the log line goes to standard error.
import { createMcpToolServer, serveMcpStdio } from "@omega/core";
import { lookupOrder } from "./orders.ts";

export async function main() {
  const stdio = serveMcpStdio(createMcpToolServer({ name: "orders", tools: [lookupOrder] })); // (1)
  console.error("orders MCP server ready on stdio"); // (2)
  await stdio.done; // (3)
}

if (process.argv[1] === import.meta.filename) await main();
