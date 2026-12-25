import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import type { McpLoginOptions, McpLoginResult } from "../mcp-oauth.js";
import type { ChatTuiController } from "./types.js";

/** The sign-in of a remote MCP server from the chat. The browser and the server's answer are played by `signIn`. */
let signIn: (options: McpLoginOptions) => Promise<void>;
vi.mock("../mcp-oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp-oauth.js")>()),
  loginMcpServer: async (options: McpLoginOptions) => {
    await signIn(options);
    return {} as McpLoginResult;
  },
}));
const { createLiveTuiController } = await import("./live-controller.js");
const { setMcpToken } = await import("../mcp-token-store.js");

const oauth = {
  authorizeUrl: "https://h.example/authorize",
  tokenUrl: "https://h.example/token",
  clientId: "with-secret",
  clientAuth: "client_secret_basic",
};
const docs = { name: "docs", url: "https://h.example/mcp", enabled: false, oauth };
let home: string;
let other: string;
let live: ChatTuiController;
const config = () => path.join(home, "config.json");
const save = (servers: unknown[]) => writeFile(config(), JSON.stringify({ mcpServers: servers }));

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-mcp-sign-in-"));
  other = await mkdtemp(path.join(tmpdir(), "omega-mcp-sign-in-other-"));
  // The chat runs with the home it was given. The process has another one, where nobody signed in.
  vi.stubEnv("HOME", other);
  vi.stubEnv("OMEGA_HOME", other);
  const env = { HOME: home, OMEGA_HOME: home, PATH: process.env.PATH };
  await save([docs]);
  setMcpToken(
    {
      server: "docs",
      accessToken: new RedactedSecret("access-1", "test"),
      tokenUrl: oauth.tokenUrl,
      clientId: oauth.clientId,
      clientSecret: {
        method: "client_secret_basic",
        value: new RedactedSecret("the-client-secret", "test"),
      },
      updatedAt: new Date().toISOString(),
      source: "login",
    },
    env,
  );
  live = createLiveTuiController({
    io: {
      provider: functionModel({ id: "fixture", stream: true, respond: () => "ok" }),
      memory: new InMemoryMemoryStore(),
      workspace: other,
      env,
      mcpClientFactory: () => ({
        listTools: async () => [],
        callTool: async () => ({ content: [] }),
      }),
    },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: other,
  });
  const nothing = () => {};
  await live.start({
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
}, 60_000);

afterEach(async () => {
  await live.shutdown?.();
  vi.unstubAllEnvs();
  for (const root of [home, other])
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

it("signs in with the client's secret from the chat's own home, and the settings name that client afterwards", async () => {
  let secret: string | undefined;
  signIn = async ({ provider, beforeSave }) => {
    secret = provider.clientSecret?.value.reveal();
    await save([{ ...docs, oauth: { ...oauth, clientId: "of-another-window" } }]);
    beforeSave?.();
  };
  await live.reauthMcp!("docs");
  expect(secret).toBe("the-client-secret");
  expect(JSON.parse(await readFile(config(), "utf8")).mcpServers).toEqual([docs]);
}, 60_000);

it("does not use a sign-in for a server that was removed meanwhile", async () => {
  signIn = async ({ beforeSave }) => {
    await save([]);
    beforeSave?.();
  };
  expect(await live.reauthMcp!("docs")).toEqual({
    ok: false,
    note: "MCP sign-in failed: the server was removed or got another address while Omega waited for the sign-in, so the sign-in is not used.",
  });
}, 60_000);
