import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpClient } from "@omega/core";
import type { McpProbeTarget } from "../chat/mcp-probe.js";
import { runDoctorCommand } from "./doctor-command.js";

describe("omega doctor names the remote MCP servers that wait for a sign-in or a key", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-doctor-mcp-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const oauth = {
    authorizeUrl: "https://docs.example/authorize",
    tokenUrl: "https://docs.example/token",
    clientId: "omega",
  };

  async function row(
    servers: readonly object[],
    args: readonly string[],
    answers: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ mcpServers: servers }));
    let out = "";
    const asked: string[] = [];
    await runDoctorCommand([...args, "--json"], {
      env: { OMEGA_HOME: home, PATH: "", OMEGA_DOCTOR_BROWSER_PROBE: "off" },
      workspace: home,
      stdout: {
        write: (text: string) => {
          out += text;
          return true;
        },
      },
      mcpClientFactory: (server: McpProbeTarget) => {
        asked.push(server.name);
        return {
          async listTools() {
            if (answers[server.name] !== undefined) throw new Error(answers[server.name]);
            return [{ name: "search", description: "s", inputSchema: { type: "object" as const } }];
          },
          async callTool() {
            return { content: [] };
          },
        } as McpClient;
      },
    });
    if (!args.includes("--online")) expect(asked).toEqual([]);
    const { checks } = JSON.parse(out) as { checks: { id: string }[] };
    return checks.find((check) => check.id === "mcp-config") as unknown as Record<string, unknown>;
  }

  it("the plain run reads what is saved and contacts nobody", async () => {
    expect(await row([{ name: "docs", url: "https://docs.example/mcp" }], [])).toMatchObject({
      status: "ok",
      measured: "1 server(s) configured · 1 remote, not contacted (omega doctor --online asks)",
    });
    expect(
      await row(
        [
          { name: "docs", url: "https://docs.example/mcp", oauth },
          { name: "issues", url: "https://issues.example/mcp", authTokenEnv: "ISSUES_KEY" },
          { name: "off", url: "https://off.example/mcp", oauth, enabled: false },
        ],
        [],
      ),
    ).toMatchObject({
      status: "warn",
      measured:
        "3 server(s) configured · waiting for a sign-in: docs · key not set: issues (ISSUES_KEY)",
      fixCommand: "omega mcp login docs",
    });
    expect((await row([{ name: "local", command: "server" }], [])).measured).toBe(
      "1 server(s) configured",
    );
  });

  it("on Windows, where no key can be saved, a server whose key is not set is named too", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const servers = [
        { name: "docs", url: "https://docs.example/mcp", oauth },
        { name: "issues", url: "https://issues.example/mcp", authTokenEnv: "ISSUES_KEY" },
      ];
      for (const args of [[], ["--online"]]) {
        const { measured } = await row(servers, args);
        expect(measured).toContain("key not set: issues (ISSUES_KEY)");
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("--online asks each server and leads to the sign-in", async () => {
    const servers = [
      { name: "open", url: "https://open.example/mcp" },
      { name: "docs", url: "https://docs.example/mcp" },
    ];
    expect(
      await row(servers, ["--online"], { docs: "MCP HTTP request failed with status 401." }),
    ).toMatchObject({
      status: "warn",
      measured: "2 server(s) configured · waiting for a sign-in: docs",
      fixCommand: "omega mcp login docs",
    });
    expect(await row(servers, ["--online"])).toMatchObject({
      status: "ok",
      measured: "2 server(s) configured · 2 of 2 remote answered",
    });
    expect(
      (await row(servers, ["--online"], { docs: "MCP HTTP request timed out." })).measured,
    ).toBe(
      "2 server(s) configured · 1 of 2 remote answered, no answer: docs (omega mcp test docs)",
    );
  });
});
