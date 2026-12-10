import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configuredServers } from "../mcp-command.js";
import { loadChatConfig } from "./config.js";
import { addConnector, addConnectorWithPrompt, connectorById, connectorServerEntry } from "./connectors.js";
import { createChatMcpClient } from "./mcp-bridge.js";

vi.mock("./connector-recipes.generated.js", () => ({
  WITHDRAWN_CONNECTORS: [],
  CONNECTOR_CATALOG: [{
    id: "synthetic-settings", label: "Synthetic settings", category: "dev", summary: "Synthetic connector.",
    auth: "api_key", requiresEnv: ["SYNTHETIC_SHAPES_API_KEY"], publisher: "vendor",
    settingsHeaders: [
      { name: "X-Workspace", label: "Workspace", help: "Non-secret workspace slug." },
      { name: "X-Realm", label: "Realm", prefix: "Realm " }
    ],
    server: { url: "https://mcp.settings.example/mcp", authTokenEnv: "SYNTHETIC_SHAPES_API_KEY", authHeader: "X-Key" }
  }, {
    id: "synthetic-fixed", label: "Synthetic fixed scope", category: "dev", summary: "Synthetic connector.",
    auth: "api_key", requiresEnv: ["SYNTHETIC_SHAPES_API_KEY"], publisher: "vendor",
    settingsHeaders: [{ name: "X-Workspace", label: "Workspace" }],
    server: { url: "https://mcp.settings.example/mcp", authTokenEnv: "SYNTHETIC_SHAPES_API_KEY", authHeader: "X-Key", headers: { "X-Scope": "mcp.read" }, nonSecretHeaders: ["X-Scope"] }
  }]
}));

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-connector-settings-"));
  env = { HOME: home, OMEGA_HOME: home };
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("HOME", home);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected mocked request"); }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("connector setting prompts", () => {
  it("prompts only user settings, persists ordinary headers, and sends settings with the one secret", async () => {
    const prompt = vi.fn(async (setting: { name: string }) => setting.name === "X-Workspace" ? "synthetic-team" : "synthetic-region");
    const io = { env };
    const result = await addConnectorWithPrompt("synthetic-settings", prompt, "user", io);
    expect(result.ok).toBe(true);
    expect(prompt.mock.calls.map(([setting]) => setting.name)).toEqual(["X-Workspace", "X-Realm"]);
    const expected = {
      name: "synthetic-settings", url: "https://mcp.settings.example/mcp", authTokenEnv: "SYNTHETIC_SHAPES_API_KEY", authHeader: "X-Key",
      headers: { "X-Workspace": "synthetic-team", "X-Realm": "Realm synthetic-region" },
      nonSecretHeaders: ["X-Workspace", "X-Realm"]
    };
    expect(configuredServers("user", io)).toEqual([expected]);
    expect(loadChatConfig(home, env).mcpServers).toEqual([expected]);
    expect(result.note).toContain("SYNTHETIC_SHAPES_API_KEY");
    expect(result.note).not.toContain("synthetic-team");
    const sent: boolean[] = [];
    env.SYNTHETIC_SHAPES_API_KEY = "synthetic-secret-only-in-environment";
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push(headers.get("X-Key") === env.SYNTHETIC_SHAPES_API_KEY && headers.get("X-Workspace") === "synthetic-team"
        && headers.get("X-Realm") === "Realm synthetic-region");
      const request = JSON.parse(String(init?.body));
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "tools/list" ? { tools: [] } : {} }), { headers: { "content-type": "application/json" } });
    }));
    const client = createChatMcpClient(expected, env);
    try {
      await client.listTools().catch(() => { throw new Error("synthetic settings transport failed"); });
      expect(sent.length > 0 && sent.every(Boolean)).toBe(true);
      expect(JSON.stringify(configuredServers("user", io)).includes(env.SYNTHETIC_SHAPES_API_KEY)).toBe(false);
    } finally { await client.close?.(); }
  });

  it.each([undefined, "", "   ", "synthetic\r\nX-Other: value", "synthetic\0", "x".repeat(4097)])("does not write on cancellation or invalid setting input (%j)", async (value) => {
    const result = await addConnectorWithPrompt("synthetic-settings", async () => value, "user", { env });
    expect(result.ok).toBe(false);
    expect(configuredServers("user", { env })).toEqual([]);
    if (value) expect(result.note?.includes(value)).not.toBe(true);
  });

  it("cancelling the second prompt preserves an existing connector without partial writes", async () => {
    expect(addConnector("synthetic-settings", "user", { env }, { "X-Workspace": "original-team", "X-Realm": "original-realm" }).ok).toBe(true);
    const before = configuredServers("user", { env });
    const result = await addConnectorWithPrompt("synthetic-settings", async (field) => field.name === "X-Workspace" ? "replacement-team" : undefined, "user", { env });
    expect(result.ok).toBe(false);
    expect(configuredServers("user", { env })).toEqual(before);
  });

  it("refuses synchronous addition without required settings rather than writing an incomplete connector", () => {
    expect(addConnector("synthetic-settings", "user", { env }).ok).toBe(false);
    expect(configuredServers("user", { env })).toEqual([]);
  });

  it("does not overwrite fixed headers or persist unknown supplied settings", () => {
    const entry = connectorServerEntry(connectorById("synthetic-fixed")!, {
      "X-Workspace": "synthetic-team", "X-Scope": "write", "X-Extra": "ignored"
    });
    expect(entry.headers).toEqual({ "X-Scope": "mcp.read", "X-Workspace": "synthetic-team" });
    expect(entry.nonSecretHeaders).toEqual(["X-Scope", "X-Workspace"]);
    expect("settingsHeaders" in entry).toBe(false);
  });

  it("rejects reserved, colliding and excessive setting declarations", () => {
    const recipe = connectorById("synthetic-settings")!;
    for (const names of [["Authorization"], ["Host"], ["x-key"], ["X-Workspace", "x-workspace"], ["X-A", "X-B", "X-C"]]) {
      const fields = names.map((name) => ({ name, label: name }));
      expect(() => connectorServerEntry({ ...recipe, settingsHeaders: fields }, Object.fromEntries(names.map((name) => [name, "synthetic-setting"])))).toThrow();
    }
    expect(() => connectorServerEntry({ ...recipe, server: { ...recipe.server, headers: { "X-Fixed": "fixed" } } }, {
      "X-Workspace": "synthetic-team", "X-Realm": "synthetic-region"
    })).toThrow();
  });

  it("does not prompt for an unknown connector", async () => {
    const prompt = vi.fn(async () => "unused");
    expect((await addConnectorWithPrompt("unknown", prompt, "user", { env })).ok).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
  });
});
