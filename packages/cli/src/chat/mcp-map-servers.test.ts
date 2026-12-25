/** Servers written as a map did not start in 1.9.0, so in a script they hold nothing up and add nothing to its output. */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpClient } from "@omega/core";
import {
  leftOutMcpServers,
  loadChatConfigWithDiagnostics,
  pickChatConfig,
  warningsForChatOutput,
} from "./config.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { loadChatMcpTools, MCP_MAP_SERVER_WAIT_MS } from "./mcp-bridge.js";
import { sayMapServersOnce } from "./tui/map-servers-notice.js";

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-mcp-map-"));
  env = { OMEGA_HOME: home, HOME: home, PATH: "" };
  setManagedSettingsSystemPathForTests(path.join(home, "none.json"));
});
afterEach(() => {
  vi.useRealTimers();
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

const ENTRIES = {
  good: { command: "good" },
  silent: { command: "silent" },
  gone: { command: "gone" },
  off: { command: "off", enabled: false },
};
const asMap = pickChatConfig({ mcpServers: ENTRIES }).mcpServers ?? [];
const asList =
  pickChatConfig({
    mcpServers: Object.entries(ENTRIES).map(([name, entry]) => ({ name, ...entry })),
  }).mcpServers ?? [];

/** Start the servers of a chat: `good` answers, `silent` never does, `gone` fails. */
async function start(servers: typeof asMap, script: boolean, toolCount = 1) {
  vi.useFakeTimers();
  const missing: string[] = [];
  const closed: string[] = [];
  let ended = false;
  const loading = loadChatMcpTools(
    servers,
    {
      env,
      mcpClientFactory: ({ name }: { name: string }) =>
        ({
          async listTools() {
            if (name === "silent") return new Promise(() => undefined);
            if (name === "gone") throw new Error("spawn gone ENOENT");
            return Array.from({ length: toolCount }, (_, index) => ({
              name: index === 0 ? "ping" : `ping${index}`,
              inputSchema: { type: "object" },
            }));
          },
          async callTool() {
            return { content: [] };
          },
          async close() {
            closed.push(name);
          },
        }) as unknown as McpClient,
    },
    script ? { onMapServerMissing: (line) => missing.push(line) } : {},
  ).then((result) => {
    ended = true;
    return result;
  });
  await vi.advanceTimersByTimeAsync(MCP_MAP_SERVER_WAIT_MS + 1_100);
  const endedInTime = ended;
  await vi.advanceTimersByTimeAsync(60_000);
  return { ...(await loading), missing, closed, endedInTime };
}

describe("a script with MCP servers written as a map", () => {
  it("goes on without the ones that are not there, names each once, and keeps its notes empty", async () => {
    const { tools, notes, missing, closed, endedInTime, diagnostics } = await start(asMap, true);
    expect(endedInTime).toBe(true);
    expect(tools.map(({ name }) => name)).toEqual(["good_ping"]);
    expect(notes).toEqual([]);
    expect(missing).toHaveLength(2);
    expect(missing[0]).toContain('"silent" did not answer within 5 seconds');
    expect(missing[1]).toContain('"gone"');
    expect(closed).toContain("silent");
    expect(diagnostics.map(({ name, status }) => [name, status])).toEqual([
      ["good", "imported"],
      ["silent", "unavailable"],
      ["gone", "unavailable"],
    ]);
  });

  it("changes nothing for the list form, nor for a chat a person types into", async () => {
    for (const [servers, script] of [
      [asList, true],
      [asMap, false],
    ] as const) {
      const { notes, missing, endedInTime } = await start(servers, script);
      vi.useRealTimers();
      expect(endedInTime).toBe(false);
      expect(notes).toHaveLength(4);
      expect(missing).toEqual([]);
    }
  });

  it("adds no line about tools that load on demand", async () => {
    const fromMap = await start(asMap.slice(0, 1), true, 20);
    vi.useRealTimers();
    const fromList = await start(asList.slice(0, 1), true, 20);
    expect([fromMap.smartRouting?.active, fromList.smartRouting?.active]).toEqual([true, true]);
    expect(fromMap.notes).toEqual([]);
    expect(fromList.notes).toContain(`  · ${fromList.smartRouting?.receipt}`);
  });

  it("says on stderr that managed settings block one", async () => {
    const rules = path.join(home, "managed.json");
    writeFileSync(rules, JSON.stringify({ mcp: { allowManagedOnly: true } }));
    setManagedSettingsSystemPathForTests(rules);
    const { tools, notes, missing } = await start(asMap.slice(0, 1), true);
    expect([tools, notes]).toEqual([[], []]);
    expect(missing).toEqual([expect.stringContaining("mcp.allowManagedOnly")]);
  });
});

describe("the full-screen chat", () => {
  it("says once which servers of a map now start", () => {
    const said: string[] = [];
    const handlers = { onMessage: ({ text }: { text: string }) => void said.push(text) };
    sayMapServersOnce(asList, env, handlers as never);
    sayMapServersOnce(asMap.slice(3), env, handlers as never);
    expect(said).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    sayMapServersOnce(asMap, env, handlers as never);
    sayMapServersOnce(asMap, env, handlers as never);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("good, silent, gone.");
    expect(said[0]).toContain("omega mcp disable <name>");
  });
});

describe("a server that a setting keeps from starting", () => {
  const VALUE = "not a header: v4lue";
  const remote = { url: "https://docs.example/mcp" };

  it.each([
    ["authHeader", { ...remote, authHeader: VALUE }],
    ["authPrefix", { command: "npx", authPrefix: VALUE }],
    ["nonSecretHeaders", { ...remote, nonSecretHeaders: [VALUE] }],
    ["authQueryParam", { ...remote, authQueryParam: VALUE }],
    ["transport", { ...remote, transport: "sse", authTokenEnv: "KEY", authQueryParam: "key" }],
  ])("is named with the setting, %s, and without its value", (setting, entry) => {
    const settings = {
      mcpServers: [
        { name: "docs", ...entry },
        { name: "fine", command: "npx" },
      ],
    };
    writeFileSync(path.join(home, "config.json"), JSON.stringify(settings));
    const { config, diagnostics } = loadChatConfigWithDiagnostics(path.join(home, "work"), env);
    expect(config.mcpServers?.map(({ name }) => name)).toEqual(["fine"]);
    expect(diagnostics).toEqual([expect.objectContaining({ code: "server-left-out" })]);
    expect(diagnostics[0]?.message).toContain(`"docs" in ~/.omega/config.json is not started`);
    expect(diagnostics[0]?.message).toContain(`"${setting}"`);
    expect(JSON.stringify(diagnostics)).not.toContain("v4lue");
    const off = { mcpServers: [{ name: "docs", ...entry, enabled: false }] };
    expect(leftOutMcpServers(off)).toEqual([]);
  });

  it("is told to a script on stderr, and to a person with the other warnings", () => {
    const [warning] = leftOutMcpServers({ mcpServers: { docs: { ...remote, authHeader: VALUE } } });
    const other = { code: "safety-floor", source: "project", message: "m" } as const;
    const write = vi.fn();
    expect(warningsForChatOutput([warning!, other], { write })).toEqual([other]);
    expect(write.mock.calls).toEqual([[`omega chat: ${warning!.message}\n`]]);
    expect(warningsForChatOutput([warning!, other], undefined)).toEqual([warning, other]);
  });

  it("keeps a map in the project's file out of a script's output as well", () => {
    const work = path.join(home, "work");
    const project = (mcpServers: unknown) => {
      const file = path.join(work, ".omega", "chat.config.json");
      rmSync(work, { recursive: true, force: true });
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ mcpServers }));
      return loadChatConfigWithDiagnostics(work, env);
    };
    const map = project({ docs: { command: "npx" } });
    expect(map.config.mcpServers).toBeUndefined();
    expect(warningsForChatOutput(map.diagnostics, { write: () => undefined })).toEqual([]);
    const list = project([{ name: "docs", command: "npx" }]);
    expect(warningsForChatOutput(list.diagnostics, { write: () => undefined })).toHaveLength(1);
  });
});
