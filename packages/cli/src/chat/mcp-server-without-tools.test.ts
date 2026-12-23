import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpClient } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { probeMcpServer } from "./mcp-probe.js";

interface ServerKind {
  readonly capabilities: Record<string, object>;
  /** What the server answers to `tools/list`. */
  readonly refusal: { readonly code: number; readonly message: string };
}

const offers = { resources: {}, prompts: {} };
// Servers word this refusal as they like, so only its code counts.
const unknownMethod = { code: -32601, message: "tools/list" };

/** One server for both transports: its source is the stdio child's script, and the HTTP server evaluates it. */
const answerSource = (kind: ServerKind): string => `(q) => {
  const kind = ${JSON.stringify(kind)};
  const results = {
    initialize: { protocolVersion: "2025-06-18", capabilities: kind.capabilities, serverInfo: { name: "fixture", version: "1" } },
    "resources/list": { resources: [{ uri: "memo://a", name: "a" }] },
    "resources/templates/list": { resourceTemplates: [] },
    "resources/read": { contents: [{ uri: "memo://a", text: "the memo" }] },
    "prompts/list": { prompts: [{ name: "greet" }] }
  };
  return { jsonrpc: "2.0", id: q.id, ...(q.method in results ? { result: results[q.method] } : { error: kind.refusal }) };
}`;

describe.each(["stdio", "HTTP", "HTTP that refuses with status 404"] as const)(
  "an MCP server without tools over %s",
  (transport) => {
    let home: string;
    let http: Server | undefined;
    let clients: McpClient[];

    beforeEach(() => {
      home = mkdtempSync(path.join(tmpdir(), "omega-mcp-no-tools-"));
      clients = [];
    });

    afterEach(async () => {
      for (const client of clients) await client.close?.();
      await new Promise<void>((resolve) => {
        if (http === undefined) return resolve();
        http.close(() => resolve());
        http.closeAllConnections();
      });
      http = undefined;
      rmSync(home, { recursive: true, force: true });
    });

    async function serve(kind: ServerKind): Promise<ChatMcpServerConfig> {
      if (transport === "stdio") {
        const script = `const answer=${answerSource(kind)};require("node:readline").createInterface({input:process.stdin}).on("line",(line)=>{const q=JSON.parse(line);if(q.id!==undefined)process.stdout.write(JSON.stringify(answer(q))+"\\n");});`;
        return { name: "notes", command: process.execPath, args: ["-e", script] };
      }
      const answer = new Function(`return ${answerSource(kind)}`)() as (request: {
        id?: number;
        method: string;
      }) => object;
      const server = (http = createServer((request, response) => {
        let body = "";
        request
          .setEncoding("utf8")
          .on("data", (chunk: string) => {
            body += chunk;
          })
          .on("end", () => {
            const message =
              request.method === "POST"
                ? (JSON.parse(body) as { id?: number; method: string })
                : undefined;
            if (message?.id === undefined)
              return void response.writeHead(message === undefined ? 405 : 202).end();
            const reply = answer(message) as { error?: { code: number } };
            const notFound = transport !== "HTTP" && reply.error?.code === unknownMethod.code;
            response
              .writeHead(notFound ? 404 : 200, { "content-type": "application/json" })
              .end(JSON.stringify(reply));
          });
      }));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected a TCP address");
      return { name: "notes", url: `http://127.0.0.1:${address.port}/mcp` };
    }

    const load = async (kind: ServerKind) =>
      await loadChatMcpTools(
        [await serve(kind)],
        { env: { ...process.env, OMEGA_HOME: home } },
        { onClient: (client) => clients.push(client) },
      );
    const probe = async (kind: ServerKind) =>
      await probeMcpServer(await serve(kind), { env: { ...process.env, OMEGA_HOME: home } });

    it("is connected, and its resources and prompts can be read", async () => {
      const { tools, diagnostics } = await load({ capabilities: offers, refusal: unknownMethod });
      expect(diagnostics).toMatchObject([{ status: "imported", toolCount: 0 }]);
      expect(tools.map((tool) => tool.name)).toEqual(["notes_mcp_resources", "notes_mcp_prompts"]);
      expect(await tools[0]!.execute({ action: "list" }, undefined as never)).toMatchObject({
        resources: [{ uri: "memo://a" }],
      });
      expect(
        JSON.stringify(
          await tools[0]!.execute({ action: "read", uri: "memo://a" }, undefined as never),
        ),
      ).toContain("the memo");
      expect(
        JSON.stringify(await tools[1]!.execute({ action: "list" }, undefined as never)),
      ).toContain("greet");
    });

    it("is connected when it is tried before it is added", async () => {
      expect(await probe({ capabilities: offers, refusal: unknownMethod })).toMatchObject({
        connected: true,
        toolCount: 0,
        toolNames: [],
      });
    });

    it("adds nothing to a chat when it offers nothing", async () => {
      const { tools, diagnostics } = await load({ capabilities: {}, refusal: unknownMethod });
      expect(diagnostics).toMatchObject([{ status: "imported" }]);
      expect(tools).toEqual([]);
    });

    it.each<[string, ServerKind]>([
      [
        "it declares tools and does not list them",
        {
          capabilities: { tools: {}, ...offers },
          refusal: { code: -32601, message: "no list today" },
        },
      ],
      [
        "the refusal has another reason",
        {
          capabilities: offers,
          refusal: { code: -32603, message: "Method not found: no list today" },
        },
      ],
    ])("stays unavailable, with the server's reason, when %s", async (_name, kind) => {
      const { tools, diagnostics } = await load(kind);
      expect(tools).toEqual([]);
      expect(diagnostics).toMatchObject([
        { status: "unavailable", error: expect.stringContaining("no list today") },
      ]);
    });

    it("is reported as not connected before it is added when it declares tools and does not list them", async () => {
      expect(
        await probe({
          capabilities: { tools: {} },
          refusal: { code: -32601, message: "no list today" },
        }),
      ).toMatchObject({ connected: false, error: expect.stringContaining("no list today") });
    });
  },
);
