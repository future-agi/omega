import { describe, expect, it } from "vitest";
import { createMcpToolServer, defineTool, type JsonObject } from "./index.js";

/** The generic JSON-RPC dispatch catch answers a fixed message; the original error goes to a server-side hook only. */
function serverThatThrowsOnList(onInternalError?: (error: unknown) => void) {
  const failure = new Error("open /srv/x failed for rec_9");
  let armed = false;
  const tool = defineTool({
    name: "echo",
    description: "Echoes.",
    inputSchema: { properties: {} },
    execute: async () => ({})
  });
  const hostile = Object.create(tool, { description: { get() { if (armed) throw failure; return "Echoes."; }, enumerable: true } });
  const server = createMcpToolServer({ tools: [hostile], ...(onInternalError === undefined ? {} : { onInternalError }) });
  armed = true;
  return { server, failure };
}

describe("MCP generic internal error", () => {
  it("(b) answers exactly `Internal error.` with neither the path nor the id, and the hook receives the original once", async () => {
    const seen: unknown[] = [];
    const { server, failure } = serverThatThrowsOnList((error) => { seen.push(error); });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonObject;
    expect((reply.error as JsonObject).message).toBe("Internal error.");
    expect(JSON.stringify(reply)).not.toMatch(/srv\/x|rec_9/);
    expect(seen).toEqual([failure]);
  });

  it("(b2) a throwing hook is ignored and the reply is the same", async () => {
    const { server } = serverThatThrowsOnList(() => { throw new Error("sink down /srv/y"); });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonObject;
    expect((reply.error as JsonObject).message).toBe("Internal error.");
  });

  it("(b3) without a hook the reply is the same", async () => {
    const { server } = serverThatThrowsOnList();
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonObject;
    expect((reply.error as JsonObject).message).toBe("Internal error.");
  });

  it("(c) the INVALID_REQUEST and method-not-found messages are unchanged", async () => {
    const { server } = serverThatThrowsOnList();
    const invalid = (await server.handle({ jsonrpc: "1.0", id: 1, method: "x" } as unknown as JsonObject)) as JsonObject;
    expect((invalid.error as JsonObject).message).toBe("Invalid Request: expected a JSON-RPC 2.0 object.");
    const nomethod = (await server.handle({ jsonrpc: "2.0", id: 2 } as JsonObject)) as JsonObject;
    expect((nomethod.error as JsonObject).message).toBe("Invalid Request: no method.");
    const unknown = (await server.handle({ jsonrpc: "2.0", id: 3, method: "nope/x" })) as JsonObject;
    expect((unknown.error as JsonObject).message).toBe("Method not found: nope/x");
  });
});
