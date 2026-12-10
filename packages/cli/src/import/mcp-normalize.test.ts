import { describe, expect, it } from "vitest";
import { normalizeMcpServer, normalizeMcpServerMap, normalizeMcpServersDoc } from "./mcp-normalize.js";

describe("normalizeMcpServer", () => {
  it("normalizes a stdio server (command + args + env)", () => {
    const server = normalizeMcpServer("github", {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: "tok" }
    });
    expect(server).toEqual({
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: "tok" }
    });
  });

  it("normalizes an http server and accepts serverUrl/server_url spellings", () => {
    expect(normalizeMcpServer("remote", { url: "https://a" })?.transport).toBe("http");
    expect(normalizeMcpServer("remote", { serverUrl: "https://b" })?.url).toBe("https://b");
    expect(normalizeMcpServer("remote", { server_url: "https://c" })?.url).toBe("https://c");
  });

  it("accepts snake_case auth_token_env and coerces scalar env values to strings", () => {
    const server = normalizeMcpServer("x", { url: "https://a", auth_token_env: "TOK", env: { N: 5, B: true } });
    expect(server?.authTokenEnv).toBe("TOK");
    expect(server?.env).toEqual({ N: "5", B: "true" });
  });

  it("drops a server with neither command nor url", () => {
    expect(normalizeMcpServer("bad", { args: ["x"] })).toBeUndefined();
    expect(normalizeMcpServer("bad", "not-an-object")).toBeUndefined();
    expect(normalizeMcpServer("", { command: "x" })).toBeUndefined();
  });
});

describe("normalizeMcpServerMap / normalizeMcpServersDoc", () => {
  it("normalizes a map and sorts by name, skipping junk entries", () => {
    const servers = normalizeMcpServerMap({
      zeta: { command: "z" },
      alpha: { command: "a" },
      broken: { nothing: true }
    });
    expect(servers.map((s) => s.name)).toEqual(["alpha", "zeta"]);
  });

  it("unwraps a doc's mcpServers field", () => {
    const servers = normalizeMcpServersDoc({ mcpServers: { one: { url: "https://one" } } });
    expect(servers).toHaveLength(1);
    expect(servers[0]?.transport).toBe("http");
  });

  it("returns [] for a non-object input", () => {
    expect(normalizeMcpServerMap(null)).toEqual([]);
    expect(normalizeMcpServersDoc(42)).toEqual([]);
  });
});
