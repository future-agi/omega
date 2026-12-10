// The Playwright MCP server drives a real headless browser. Omega starts it with npx, opens a page
// served on 127.0.0.1, reads the page's accessibility snapshot and clicks a button by its ref.
// It downloads the server on first use and needs Playwright's browser, installed once with
// `npx -y @playwright/mcp@0.0.83 install-browser chrome-for-testing`.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpStdioClient } from "@omega/core";

export const PLAYWRIGHT = ["-y", "@playwright/mcp@0.0.83", "--headless", "--isolated", "--browser", "chromium"];

const PAGE = `<!doctype html><title>Orders</title><h1>Order A-1001</h1><p id="status">Status: packed</p>
<button onclick="document.getElementById('status').textContent='Status: shipped'">Mark shipped</button>`;

export async function main(args: string[] = PLAYWRIGHT) {
  const site = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve)); // (1)
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const client = new McpStdioClient({ command: "npx", args, requestTimeoutMs: 120_000 }); // (2)
  try {
    const tools = await client.listTools();
    console.log(`tools: ${tools.length}, including ${["browser_navigate", "browser_snapshot", "browser_click"].filter((name) => tools.some((entry) => entry.name === name)).join(", ")}`);

    await call(client, "browser_navigate", { url }); // (3)
    const before = await call(client, "browser_snapshot", {});
    console.log(`before: ${line(before, "Status:")}`);

    const ref = /button "Mark shipped" \[ref=(\w+)\]/.exec(before)?.[1]; // (4)
    await call(client, "browser_click", { element: "Mark shipped button", target: ref! });
    const after = await call(client, "browser_snapshot", {});
    console.log(`clicked ref ${ref}; after: ${line(after, "Status:")}`);
    return { tools, before, after, ref };
  } finally {
    await client.close(); // (5)
    site.close();
  }
}

// A tool error comes back as a result with isError, not as an exception: stop on one.
async function call(client: McpStdioClient, name: string, args: Record<string, string>): Promise<string> {
  const result = await client.callTool(name, args);
  const text = (result.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
  if (result.isError === true) throw new Error(`${name} failed: ${text}`);
  return text;
}

function line(snapshot: string, needle: string): string {
  return snapshot.split("\n").find((entry) => entry.includes(needle))?.trim() ?? "(not found)";
}

if (process.argv[1] === import.meta.filename) await main();
