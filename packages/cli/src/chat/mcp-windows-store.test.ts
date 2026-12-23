import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpClient } from "@omega/core";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { describeMcpProbeAuth, probeMcpServer } from "./mcp-probe.js";
import { storedMcpSecret, storedMcpSecretNames } from "./mcp-stored-secrets.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-mcp-win-"));
  env = { OMEGA_HOME: home };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
});
afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  await rm(home, { recursive: true, force: true });
});

const failing = (): McpClient => ({
  async listTools() {
    throw new Error("spawn npx ENOENT");
  },
  async callTool() {
    return { content: [] };
  },
});

describe("a server that does not start on Windows, where no secret can be saved", () => {
  it("reads the refused store as empty", () => {
    expect(storedMcpSecret("API_KEY", env)).toBeUndefined();
    expect(storedMcpSecretNames(env)).toEqual([]);
  });

  it("is reported by the chat bridge, and the other servers still load", async () => {
    const working: McpClient = {
      async listTools() {
        return [{ name: "hi", inputSchema: { type: "object" } }];
      },
      async callTool() {
        return { content: [] };
      },
    };
    const result = await loadChatMcpTools(
      [
        { name: "files", command: "npx" },
        { name: "ok", command: "node" },
      ],
      { env, mcpClientFactory: (server) => (server.name === "ok" ? working : failing()) },
      { hintSurface: "line" },
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["ok_hi"]);
    expect(result.notes[0]).toContain('command "npx" not found on PATH');
    expect(result.notes.join("\n")).not.toContain("Private file path");
  });

  it("is reported by omega mcp test, with a key that is not set", async () => {
    const server = { name: "files", command: "npx", env: { API_KEY: "" } };
    const result = await probeMcpServer(server, {
      env,
      mcpClientFactory: failing,
      surface: "line",
    });
    expect(result).toMatchObject({ connected: false, failure: "spawn-missing" });
    expect(describeMcpProbeAuth(server, env)).toBe("env API_KEY (missing)");
  });
});
