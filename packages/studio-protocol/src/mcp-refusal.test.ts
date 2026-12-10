// A request cannot add MCP servers: every parser whose body becomes run input refuses `mcpServers`, `mcpApproval`,
// their snake_case spellings, `server_url` and a `{ type: "mcp" }` entry anywhere in the body, with one fixed code.
import { describe, expect, it } from "vitest";
import * as protocol from "./index.js";

const api = protocol as unknown as Record<string, (value: unknown) => unknown>;

const carriers: readonly [string, unknown][] = [
  ["mcpServers key", { mcpServers: [{ label: "x", url: "https://mcp.example.test/sse" }] }],
  ["mcpApproval key", { mcpApproval: true }],
  ["mcpApprovalBridge key", { mcpApprovalBridge: false }],
  ["mcp_servers key", { mcp_servers: [] }],
  ["server_url key", { tools: [{ server_url: "https://mcp.example.test/sse" }] }],
  ["tool entry of type mcp", { tools: [{ type: "mcp", server_label: "x", server_url: "https://mcp.example.test/sse" }] }],
  ["deeply nested tool entry", { a: [{ b: { c: [[{ type: "mcp" }]] } }] }]
];

// Each parser with a minimal valid body and the place the carrier is put.
const parsers: readonly [string, Record<string, unknown>, (carrier: unknown) => Record<string, unknown>][] = [
  ["parseStudioRunRequest", { input: "hi" }, (c) => ({ input: "hi", metadata: { c } })],
  ["parseStudioEntryRunRequest", { input: "hi" }, (c) => ({ input: { c } })],
  ["parseStudioResumeRequest", { checkpointId: "cp" }, (c) => ({ checkpointId: "cp", input: { c } })],
  ["parseStudioContinueRequest", { checkpointId: "cp" }, (c) => ({ checkpointId: "cp", answer: { interruptId: "i", value: { c } } })],
  ["parseStudioInterruptResolveRequest", { decision: "approve" }, (c) => ({ decision: "approve", update: { c } })],
  ["parseStudioThreadStateUpdate", { values: { a: 1 } }, (c) => ({ values: { c } })],
  ["parseStudioForkRequest", { checkpointId: "cp" }, (c) => ({ checkpointId: "cp", patch: { c } })],
  ["parseStudioCronCreate", { schedule: "* * * * *", request: { input: "hi" } }, (c) => ({ schedule: "* * * * *", request: { input: { c } } })],
  ["parseStudioDatasetRowRequest", { input: "hi" }, (c) => ({ input: { c } })],
  ["parseStudioEvaluatorCreateRequest", { name: "ev", judge: { kind: "output.contains", params: { text: "a" } } }, (c) => ({ name: "ev", judge: { kind: "output.contains", params: { text: "a", c } } })]
];

describe("MCP servers cannot come from a request", () => {
  for (const [name, , build] of parsers) {
    for (const [label, carrier] of carriers) {
      it(`${name} refuses a ${label}`, () => {
        let error: unknown;
        try { api[name]!(build(carrier)); } catch (thrown) { error = thrown; }
        expect(error, `${name} accepted it`).toBeInstanceOf(protocol.StudioProtocolError);
        const refusal = error as InstanceType<typeof protocol.StudioProtocolError>;
        expect(refusal.code).toBe("mcp_servers_not_allowed");
        expect(refusal.status).toBe(400);
        expect(refusal.message).toBe("A request cannot add MCP servers.");
      });
    }
  }

  it("does not refuse the word mcp as a value, or a non-mcp type", () => {
    expect(() => api["parseStudioRunRequest"]!({ input: { text: "mcp", type: "message", note: "server_url" } })).not.toThrow();
  });

  it("refuses without recursing without bound on a deep body", () => {
    let deep: unknown = { type: "mcp" };
    for (let i = 0; i < 50_000; i += 1) deep = { next: deep };
    expect(() => api["parseStudioRunRequest"]!({ input: "x", metadata: { deep } })).toThrow(/MCP servers/);
  });

  it("is cycle safe", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => (protocol as unknown as Record<string, (v: unknown) => void>)["refuseMcpServers"]!(cyclic)).not.toThrow(RangeError);
  });
  describe("server_url is refused only in a tool-shaped object", () => {
    const run = (carrier: unknown) => () => api["parseStudioRunRequest"]!({ input: "hi", metadata: { carrier } });
    it("passes a data field named server_url", () => {
      expect(run({ webhook: { server_url: "https://example.test/hook" } })).not.toThrow();
      expect(run({ server_url: "https://example.test/hook" })).not.toThrow();
    });
    it("refuses a server_url beside server_label, require_approval, allowed_tools or type", () => {
      for (const sibling of [{ server_label: "x" }, { require_approval: "never" }, { allowed_tools: ["a"] }, { type: "remote" }]) {
        expect(run({ ...sibling, server_url: "https://example.test" }), JSON.stringify(sibling)).toThrow(/MCP servers/);
      }
    });
    it("refuses a server_url inside a tools or mcpServers array, and inside provider options tools", () => {
      expect(run({ tools: [{ server_url: "https://example.test" }] })).toThrow(/MCP servers/);
      expect(run({ providerOptions: { openai: { tools: [{ url: "x", server_url: "https://example.test" }] } } })).toThrow(/MCP servers/);
    });
    it("refuses type mcp at any depth and each mcp key", () => {
      expect(run({ a: [{ b: { type: "mcp" } }] })).toThrow(/MCP servers/);
      for (const key of ["mcpServers", "mcp_servers", "mcpApproval", "mcp_approval", "mcpApprovalBridge", "mcp_approval_bridge"]) expect(run({ [key]: 1 }), key).toThrow(/MCP servers/);
    });
  });

  describe("a run command body", () => {
    const parse = api["parseStudioRunCommandRequest"]!;
    const refused = (command: unknown) => () => parse({ command });
    it("refuses resume, update and goto bodies that carry an MCP server", () => {
      const tool = { type: "mcp", server_label: "x" };
      for (const command of [
        { resume: { tool } },
        { update: { messages: [tool] } },
        { update: { mcpServers: [] } },
        { goto: { node: "a", send: { mcp_servers: [] } } }
      ]) {
        let error: unknown;
        try { parse({ command }); } catch (thrown) { error = thrown; }
        expect((error as { code?: string }).code, JSON.stringify(command)).toBe("mcp_servers_not_allowed");
      }
    });
    it("passes the same bodies without one", () => {
      expect(refused({ resume: { answer: "yes" } })).not.toThrow();
      expect(refused({ update: { messages: [] } })).not.toThrow();
      expect(refused({ goto: "next" })).not.toThrow();
    });
  });
});
