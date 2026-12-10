import { expect, it } from "vitest";
import { connectAndRegisterMcpServer } from "./mcp-registry.js";
import { ToolRegistry } from "./tools.js";

it("refreshes HTTP discovery on an observed tools/list_changed SSE notification, not a request", async () => {
  let lists = 0;
  let sendNotification = false;
  const options = {
    allowlist: [{ id: "changing", name: "Changing", description: "Changing tools", transport: "http" as const, url: "https://example.test/mcp" }],
    cacheToolsList: true,
    fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/call") {
        const change = { jsonrpc: "2.0", method: "notifications/tools/list_changed", ...(sendNotification ? {} : { id: 9001 }) };
        const reply = { jsonrpc: "2.0", id, result: { content: [] } };
        return new Response([change, reply].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } });
      }
      const result = method === "tools/list" ? { tools: [{ name: `tool-${++lists}` }] } : {};
      return Response.json({ jsonrpc: "2.0", id, result });
    }
  };
  const { client } = await connectAndRegisterMcpServer("changing", new ToolRegistry(), options);
  expect((await client.listTools())[0]?.name).toBe("tool-1");
  await client.callTool("signal", {});
  expect((await client.listTools())[0]?.name).toBe("tool-1");
  sendNotification = true;
  await client.callTool("signal", {});
  expect((await client.listTools())[0]?.name).toBe("tool-2");
  expect((await client.listTools())[0]?.name).toBe("tool-2");
  expect(lists).toBe(2);
});
