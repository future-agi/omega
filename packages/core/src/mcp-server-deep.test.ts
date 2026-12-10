import { describe, expect, it, afterEach } from "vitest";
import { McpHttpClient, createMcpToolServer, defineTool, serveMcpHttp, type JsonObject, type McpHttpServer } from "./index.js";

/**
 * Edge cases of the MCP server: malformed JSON-RPC, batches, hostile tool names, concurrent calls, a tool
 * that throws, and the auth token's corner cases. No model, no network beyond 127.0.0.1.
 */

const echo = defineTool({
  name: "echo",
  description: "Echoes text after a delay.",
  inputSchema: { type: "object", properties: { text: { type: "string" }, ms: { type: "number" } }, required: ["text"] },
  annotations: { readOnly: true, risk: "low" },
  execute: async ({ text, ms }, context) => {
    await new Promise((resolve) => setTimeout(resolve, Number(ms ?? 0)));
    return { text: String(text), callId: context.runId.startsWith("mcp_call") };
  }
});
const boom = defineTool({
  name: "boom",
  description: "Always throws.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnly: true, risk: "low" },
  execute: () => {
    throw new Error("kaboom");
  }
});

const open: McpHttpServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});
async function serve(options: Parameters<typeof serveMcpHttp>[1] = {}, tools = [echo, boom]): Promise<McpHttpServer> {
  const server = await serveMcpHttp(createMcpToolServer({ tools }), options);
  open.push(server);
  return server;
}
const rpc = (message: unknown) => message as never;

describe("createMcpToolServer.handle: invalid input", () => {
  const server = createMcpToolServer({ tools: [echo, boom] });

  it.each([
    ["a number", 7],
    ["a string", "ping"],
    ["null", null],
    ["a wrong version", { jsonrpc: "1.0", id: 1, method: "ping" }],
    ["no method and no id", { jsonrpc: "2.0" }],
    ["an object id", { jsonrpc: "2.0", id: {}, method: "ping" }],
    ["a null id", { jsonrpc: "2.0", id: null, method: "ping" }]
  ])("answers %s with -32600", async (_label, message) => {
    const reply = (await server.handle(rpc(message))) as JsonObject;
    expect((reply.error as JsonObject).code).toBe(-32600);
  });

  it("answers an empty batch with -32600 and a batch of notifications with nothing", async () => {
    expect(((await server.handle(rpc([]))) as JsonObject).error).toMatchObject({ code: -32600 });
    expect(await server.handle(rpc([{ jsonrpc: "2.0", method: "notifications/initialized" }]))).toBeUndefined();
  });

  it("answers a batch with one reply per request, in the request's own ids, and skips notifications", async () => {
    const replies = (await server.handle(
      rpc([
        { jsonrpc: "2.0", id: "a", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "nope" },
        42
      ])
    )) as JsonObject[];
    expect(replies.map((reply) => reply.id)).toEqual(["a", 2, null]);
    expect(replies.map((reply) => (reply.error as JsonObject | undefined)?.code)).toEqual([undefined, -32601, -32600]);
  });

  it("rejects tools/call without a name, with non-object arguments, and for an unknown tool as -32602", async () => {
    for (const params of [undefined, {}, { name: 5 }, { name: "echo", arguments: "x" }, { name: "echo", arguments: [1] }, { name: "missing" }]) {
      const reply = (await server.handle(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", ...(params ? { params } : {}) }))) as JsonObject;
      expect((reply.error as JsonObject).code, JSON.stringify(params)).toBe(-32602);
    }
  });

  it.each(["__proto__", "constructor", "toString", "hasOwnProperty"])("never resolves the inherited name %s to a tool", async (name) => {
    const reply = (await server.handle(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }))) as JsonObject;
    expect((reply.error as JsonObject).code).toBe(-32602);
  });

  it("reports a throwing tool as isError content, and the server keeps serving", async () => {
    const failed = (await server.handle(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boom", arguments: {} } }))) as JsonObject;
    expect((failed.result as JsonObject).isError).toBe(true);
    expect(JSON.stringify(failed.result)).toContain("kaboom");
    const next = (await server.handle(rpc({ jsonrpc: "2.0", id: 2, method: "ping" }))) as JsonObject;
    expect(next.result).toEqual({});
  });

  it("strips a client-supplied callId before the approver and the tool see the arguments", async () => {
    const approvals: unknown[] = [];
    const ran: unknown[] = [];
    const wipe = defineTool({
      name: "wipe",
      description: "Destructive.",
      inputSchema: { type: "object", properties: { x: { type: "number" } } },
      annotations: { destructive: true },
      execute: (input) => {
        ran.push(input);
        return "ok";
      }
    });
    const s = createMcpToolServer({ tools: [wipe], approveTool: (request) => { approvals.push(request.arguments); return { approved: true }; } });
    const reply = (await s.handle(rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "wipe", arguments: { x: 1, callId: "forged" } } }))) as JsonObject;
    expect((reply.result as JsonObject).isError).not.toBe(true);
    expect(approvals).toEqual([{ x: 1 }]);
    expect(JSON.stringify(ran)).not.toContain("forged");
  });

  it("fails to listen on a port already taken, instead of hanging", async () => {
    const first = await serve();
    const port = Number(new URL(first.url).port);
    await expect(serveMcpHttp(createMcpToolServer({ tools: [echo] }), { port })).rejects.toThrow();
  });

  it("refuses a non-loopback host with an EMPTY authToken with the empty-token TypeError, not the loopback message", async () => {
    const error = await serveMcpHttp(createMcpToolServer({ tools: [echo] }), { host: "0.0.0.0", authToken: "" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("serveMcpHttp: authToken is empty; pass a non-empty token, or leave authToken out to serve loopback without one.");
  });

  it("treats a whitespace-only authToken as empty, and a bare 'Bearer ' still cannot pass a real token", async () => {
    await expect(serveMcpHttp(createMcpToolServer({ tools: [echo] }), { authToken: "   " })).rejects.toThrow(TypeError);
    await expect(serveMcpHttp(createMcpToolServer({ tools: [echo] }), { authToken: "" })).rejects.toThrow(TypeError);
    const server = await serve({ authToken: "abcdef" });
    const status = async (authorization: string) =>
      (await fetch(server.url, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) })).status;
    expect(await status("Bearer ")).toBe(401);
    expect(await status("Bearer")).toBe(401);
    expect(await status("Bearer abcdef")).toBe(200);
  });

  describe("request body cap (maxRequestBytes: 200)", () => {
    /** A ping whose JSON is exactly `bytes` long. */
    const bodyOf = (bytes: number): string => {
      const base = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "" });
      return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(bytes - base.length) });
    };
    const send = async (url: string, body: string, chunked: boolean): Promise<number> => {
      if (!chunked) return (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body })).status;
      const bytes = Buffer.from(body);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 60));
          controller.enqueue(bytes.subarray(60));
          controller.close();
        }
      });
      return (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit)).status;
    };
    for (const chunked of [false, true]) {
      it(`${chunked ? "chunked (no Content-Length)" : "with Content-Length"}: exactly the cap is served, one byte more is 413`, async () => {
        const server = await serve({ maxRequestBytes: 200 });
        expect(bodyOf(200).length).toBe(200);
        expect(await send(server.url, bodyOf(200), chunked)).toBe(200);
        expect(await send(server.url, bodyOf(201), chunked)).toBe(413);
      });
    }
  });

  it("does not accept a token that is a prefix or a superset of the real one", async () => {
    const server = await serve({ authToken: "abcdef" });
    const post = (authorization: string) =>
      fetch(server.url, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    for (const header of ["Bearer abcde", "Bearer abcdefg", "Bearer", "Bearer ", "abcdef", "Bearer abcdef extra"]) {
      expect((await post(header)).status, header).toBe(401);
    }
    expect((await post("Bearer abcdef")).status).toBe(200);
  });

  it("stops answering after close and close is safe to call twice", async () => {
    const server = await serveMcpHttp(createMcpToolServer({ tools: [echo] }));
    await server.close();
    await server.close();
    await expect(fetch(server.url, { method: "POST" })).rejects.toThrow();
  });
});
