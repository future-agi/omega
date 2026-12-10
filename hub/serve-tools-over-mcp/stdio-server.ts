// The same read-only tool over stdio: an MCP client starts this file as a process and talks to it on
// standard input and output. Standard output carries only MCP messages, so the log line goes to stderr.
import { createMcpToolServer, serveMcpStdio } from "@omega/core";
import { lookupOrder } from "./orders.ts";

if (process.argv[1] === import.meta.filename) {
  const stdio = serveMcpStdio(createMcpToolServer({ name: "orders", tools: [lookupOrder] }));
  console.error("orders MCP server ready on stdio");
  await stdio.done;
}
