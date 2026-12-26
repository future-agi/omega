import type { McpClient } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import { unloadMcpServerTools } from "./tui/mcp-toggle.js";
import { formatTuiStartupException } from "./tui/turn-error-copy.js";

const fakeClient = (server: ChatMcpServerConfig, toolNames: readonly string[]): McpClient => ({
  async listTools() {
    return toolNames.map((name) => ({ name, inputSchema: { type: "object" as const } }));
  },
  async callTool(tool) {
    return { content: [{ type: "text", text: `${server.name} ran ${tool}` }] };
  },
});
const io = (toolsOf: Record<string, readonly string[]>) => ({
  mcpClientFactory: (server: ChatMcpServerConfig) => fakeClient(server, toolsOf[server.name]!),
});
const servers = (...names: string[]): ChatMcpServerConfig[] =>
  names.map((name) => ({ name, command: "x" }));
type Loaded = Awaited<ReturnType<typeof loadChatMcpTools>>;
const names = (loaded: Pick<Loaded, "tools">): string[] => loaded.tools.map(({ name }) => name);
const run = async (loaded: Pick<Loaded, "tools">, name: string): Promise<string> =>
  JSON.stringify(await loaded.tools.find((tool) => tool.name === name)!.execute({}, {} as never));

describe("MCP servers that give a tool of the same name", () => {
  beforeEach(resetMcpLiveGateForTests);
  afterEach(resetMcpLiveGateForTests);

  it("keeps the first server's tool, leaves out only that tool of the second, and names both", async () => {
    const loaded = await loadChatMcpTools(
      servers("my mail", "my_mail", "c"),
      io({ "my mail": ["send"], my_mail: ["send", "find"], c: ["send"] }),
    );
    expect(names(loaded)).toEqual(["my_mail_send", "my_mail_find", "c_send"]);
    expect(await run(loaded, "my_mail_send")).toContain("my mail ran send");
    expect(await run(loaded, "my_mail_find")).toContain("my_mail ran find");
    expect(loaded.notes.filter((note) => note.includes("⚠"))).toEqual([
      "  ⚠ 1 tool of MCP server 'my_mail' is left out: 'my mail' already gave a tool with this name (my_mail_send). To use both, add one of the servers under another name",
    ]);
    expect(loaded.diagnostics.map((d) => [d.name, d.status, d.toolNames])).toEqual([
      ["my mail", "imported", ["my_mail_send"]],
      ["my_mail", "imported", ["my_mail_find"]],
      ["c", "imported", ["c_send"]],
    ]);
  });

  it("loads all tools of both servers when only the names of the servers are alike", async () => {
    const loaded = await loadChatMcpTools(
      servers("a b", "a_b"),
      io({ "a b": ["read"], a_b: ["write"] }),
    );
    expect(names(loaded)).toEqual(["a_b_read", "a_b_write"]);
    expect(loaded.notes.join("\n")).not.toContain("⚠");
  });

  it("says it in one line, however many tools are left out", async () => {
    const many = Array.from({ length: 40 }, (_, index) => `t${index}`);
    const loaded = await loadChatMcpTools(servers("a b", "a_b"), io({ "a b": many, a_b: many }));
    expect(loaded.tools).toHaveLength(40);
    const warned = loaded.notes.filter((note) => note.includes("⚠"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("40 tools of MCP server 'a_b' are left out");
    expect(warned[0]).toContain("(a_b_t0, a_b_t1, a_b_t2 and 37 more)");
  });

  it("finds the same name also when the names of the servers are not alike", async () => {
    const loaded = await loadChatMcpTools(servers("a", "a_b"), io({ a: ["b_c"], a_b: ["c", "d"] }));
    expect(names(loaded)).toEqual(["a_b_c", "a_b_d"]);
    expect(await run(loaded, "a_b_c")).toContain("a ran b_c");
    expect(loaded.notes.join("\n")).toContain(
      "1 tool of MCP server 'a_b' is left out: 'a' already",
    );
  });

  it("loads the second server's tool when the first is off or does not answer", async () => {
    const off = await loadChatMcpTools(
      [{ name: "a b", command: "x", enabled: false }, ...servers("a_b")],
      io({ "a b": ["echo"], a_b: ["echo"] }),
    );
    expect(await run(off, "a_b_echo")).toContain("a_b ran echo");
    resetMcpLiveGateForTests();
    const down = await loadChatMcpTools(servers("a b", "a_b"), {
      mcpClientFactory: (server) =>
        server.name === "a_b"
          ? fakeClient(server, ["echo"])
          : {
              ...fakeClient(server, []),
              listTools: () => Promise.reject(new Error("ECONNREFUSED")),
            },
    });
    expect(await run(down, "a_b_echo")).toContain("a_b ran echo");
  });

  it("does not take over a tool that a running chat already has", async () => {
    const first = await loadChatMcpTools(servers("a"), io({ a: ["b_c"] }));
    const later = await loadChatMcpTools(servers("a_b"), io({ a_b: ["c", "d"] }));
    expect(names(later)).toEqual(["a_b_d"]);
    expect(later.notes.join("\n")).toContain("1 tool of MCP server 'a_b' is left out: 'a' already");
    expect(await run(first, "a_b_c")).toContain("a ran b_c");
    // The same server again, as /mcp reconnect does it, keeps its own tools.
    const again = await loadChatMcpTools([{ name: "a", command: "y" }], io({ a: ["b_c"] }));
    expect(names(again)).toEqual(["a_b_c"]);
  });

  it("leaves out the tool of a server that answers later", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const loaded = await loadChatMcpTools(
      servers("a b", "a_b"),
      {
        mcpClientFactory: (server) => {
          const client = fakeClient(server, ["echo"]);
          return server.name === "a b"
            ? {
                ...client,
                listTools: async () => {
                  await answered;
                  return client.listTools();
                },
              }
            : client;
        },
      },
      { waitMs: 25 },
    );
    expect(await run(loaded, "a_b_echo")).toContain("a_b ran echo");
    answer();
    const late = await loaded.connecting![0]!.settled;
    expect(late.tools).toEqual([]);
    expect(late.notes.join("\n")).toContain(
      "1 tool of MCP server 'a b' is left out: 'a_b' already",
    );
    expect(await run(loaded, "a_b_echo")).toContain("a_b ran echo");
  });

  const withResources = {
    mcpClientFactory: (server: ChatMcpServerConfig) => ({
      ...fakeClient(server, ["send"]),
      getServerCapabilities: async () => ({ resources: {} }),
      listResources: async () => [{ uri: "file:///one", name: `a page of ${server.name}` }],
    }),
  };

  it("leaves the first server its tool for resources when the second one comes later", async () => {
    const first = await loadChatMcpTools(servers("my mail"), withResources);
    const later = await loadChatMcpTools(servers("my_mail"), withResources);
    expect(names(first)).toEqual(["my_mail_send", "my_mail_mcp_resources"]);
    expect(names(later)).toEqual(["my_mail_mcp_resources_2"]);
    const list = async (loaded: Loaded, name: string): Promise<string> =>
      JSON.stringify(
        await loaded.tools
          .find((tool) => tool.name === name)!
          .execute({ action: "list" }, {} as never),
      );
    expect(await list(first, "my_mail_mcp_resources")).toContain("a page of my mail");
    expect(await list(later, "my_mail_mcp_resources_2")).toContain("a page of my_mail");
    // Loaded again, each keeps its names.
    expect(names(await loadChatMcpTools(servers("my_mail"), withResources))).toEqual([
      "my_mail_mcp_resources_2",
    ]);
    expect(names(await loadChatMcpTools(servers("my mail"), withResources))).toEqual(names(first));
  });

  it("turns off one server and leaves the other its tools", async () => {
    const loaded = await loadChatMcpTools(
      servers("my mail", "my_mail"),
      io({ "my mail": ["send"], my_mail: ["send", "find"] }),
    );
    const live = [...loaded.tools];
    const all = new Set(names(loaded));
    expect(unloadMcpServerTools("my_mail", live, all, ["my mail", "my_mail"])).toEqual([
      "my_mail_find",
    ]);
    expect(live.map(({ name }) => name)).toEqual(["my_mail_send"]);
    expect(await run(loaded, "my_mail_send")).toContain("my mail ran send");
    expect(unloadMcpServerTools("my mail", live, all, ["my mail", "my_mail"])).toEqual([
      "my_mail_send",
    ]);
    // The name stays with the first one: the second does not get it while the chat runs.
    const again = await loadChatMcpTools(servers("my_mail"), io({ my_mail: ["send", "find"] }));
    expect(names(again)).toEqual(["my_mail_find"]);
  });

  it.each([["my mail"], ["my_mail"]])(
    "turns off a tool of one server by its settings, and not that of the other, whichever answers last (%s)",
    async (slow) => {
      const loaded = await loadChatMcpTools(
        [
          { name: "my mail", command: "x" },
          { name: "my_mail", command: "x", disabledTools: ["send"] },
        ],
        {
          mcpClientFactory: (server) => {
            const client = fakeClient(server, ["send"]);
            return server.name !== slow
              ? client
              : {
                  ...client,
                  listTools: async () => {
                    await new Promise((resolve) => {
                      setTimeout(resolve, 20);
                    });
                    return client.listTools();
                  },
                };
          },
        },
      );
      expect(names(loaded)).toEqual(["my_mail_send"]);
      expect(await run(loaded, "my_mail_send")).toContain("my mail ran send");
      expect(loaded.notes.join("\n")).not.toContain("⚠");
    },
  );

  it("explains a chat that still cannot start because of two tools with one name", () => {
    const text = formatTuiStartupException(new Error("Tool already registered: my_mail_send"));
    expect(text).toContain("two of its tools have the same name, my_mail_send");
    expect(text).toContain("omega mcp list");
  });
});
