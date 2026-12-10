import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, createMcpToolServer, defineTool, type JsonObject } from "./index.js";

/** A memory store's own error text (a host path, a record id) never reaches an MCP client through `context.remember`. */
class FailingStore extends InMemoryMemoryStore {
  override async put(): Promise<never> {
    throw new Error("EACCES: open /srv/data/acme/memory.json for record rec_123");
  }
}

const remember = defineTool({
  name: "remember_note",
  description: "Remembers a note.",
  inputSchema: { properties: {} },
  execute: async (_input, context) => ({ saved: (await context.remember({ scope: "session", sessionId: "s1", content: "n", tags: [], importance: 0.5 })).id })
});

describe("an MCP tool whose memory store fails", () => {
  it("answers the client without the store's path or id", async () => {
    const server = createMcpToolServer({ tools: [remember], memory: new FailingStore() });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remember_note", arguments: {} } })) as JsonObject;
    const text = JSON.stringify(reply);
    expect(text).toContain("isError");
    expect(text).not.toMatch(/srv\/data|rec_123|EACCES/);
  });
});
