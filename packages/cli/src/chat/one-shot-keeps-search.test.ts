import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { loadChatConfig } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { mkdirSync, writeFileSync } from "node:fs";

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The tools in the first request of a one-shot line-mode run with a server that brings `count` tools. */
async function firstRequest(count: number): Promise<readonly string[]> {
  root = mkdtempSync(path.join(tmpdir(), "omega-one-shot-tools-"));
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: path.join(root, "home"),
    OMEGA_TELEMETRY: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  mkdirSync(env.OMEGA_HOME);
  writeFileSync(
    path.join(env.OMEGA_HOME, "config.json"),
    JSON.stringify({ mcpServers: [{ name: "crm", command: "fixture-only", trusted: true }] }),
  );
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s", env });
  let sent: readonly string[] | undefined;
  const provider: ModelProvider = {
    id: "fixture-tools",
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "omega-chat") sent ??= request.tools.map(({ name }) => name);
      return { content: "done" };
    },
  };
  await chatCommand(["--no-tui", "--model", "fixture-tools", "list the customers"], {
    env,
    workspace: root,
    stdinIsTty: false,
    provider,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdout: { write: () => true },
    stderr: { write: () => true },
    mcpClientFactory: () => ({
      listTools: async () =>
        Array.from({ length: count }, (_, index) => ({
          name: `op_${index + 1}`,
          description: "An operation.",
          inputSchema: { type: "object" as const },
        })),
      callTool: async () => ({ content: [] }),
    }),
  } as never);
  return sent ?? [];
}

describe("a one-shot run in line mode", () => {
  it("sends a few tools of servers, and a search in place of many", async () => {
    const few = await firstRequest(3);
    expect(few.filter((name) => name.startsWith("crm_"))).toHaveLength(3);
    rmSync(root, { recursive: true, force: true });
    const many = await firstRequest(20);
    expect(many.filter((name) => name.startsWith("crm_"))).toEqual([]);
    expect(many).toContain("tool_search");
  }, 60_000);
});

it("the setting for how long a chat waits by itself is read, and nonsense is left out", () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-wait-setting-"));
  const env = { HOME: root, OMEGA_HOME: path.join(root, "home") };
  mkdirSync(env.OMEGA_HOME);
  for (const [value, read] of [
    [3600, 3600],
    [0, 0],
    [-1, undefined],
    ["soon", undefined],
  ] as const) {
    writeFileSync(
      path.join(env.OMEGA_HOME, "config.json"),
      JSON.stringify({ chat: { retryWindowSeconds: value } }),
    );
    expect(loadChatConfig(root, env).retryWindowSeconds, String(value)).toBe(read);
  }
});
