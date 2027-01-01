import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readClaudeCodeImportables } from "../import/claude-code-reader.js";
import { readHermesImportables } from "../import/hermes-reader.js";
import { scanLocalAgents } from "../import/local-agent-scan.js";
import { normalizeMcpServer } from "../import/mcp-normalize.js";
import { configuredServers, mcpCommand } from "../mcp-command.js";
import { createCapabilitySlashCommands } from "./capability-surface.js";
import { mcpNameTakenNote, parseMcpAddArgs, shownMcpAdd } from "./mcp-add.js";
import {
  discoverExternalMcpServers,
  formatExternalMcpDiscoveryReport,
  formatExternalMcpHints,
  importExternalMcpServers,
} from "./mcp-external-bridge.js";
import { resolveTuiSlash } from "./tui/slash.js";
import { serverThings } from "./tui/things.js";
import { nodeWorldImportFs, readWorldImportBundle } from "./world-import-adapters.js";

let root: string;
let home: string;
let omegaHome: string;
let workspace: string;

const envForTest = (): NodeJS.ProcessEnv => ({
  HOME: home,
  OMEGA_HOME: omegaHome,
  PATH: process.env.PATH,
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-ext-mcp-"));
  home = path.join(root, "home");
  omegaHome = path.join(root, "omega-home");
  workspace = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(omegaHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeHermesWorld(): void {
  const hermesDir = path.join(home, ".hermes");
  mkdirSync(path.join(hermesDir, "profiles", "work"), { recursive: true });
  mkdirSync(path.join(hermesDir, "mcp-tokens"), { recursive: true });
  writeFileSync(
    path.join(hermesDir, "config.yaml"),
    [
      "model: anthropic/claude-sonnet-4-6",
      "mcp_servers:",
      "  superhuman-mail:",
      "    command: npx",
      '    args: ["-y", "@superhuman/mcp-server", "${workspaceFolder}"]',
      "    env:",
      '      SUPERHUMAN_API_KEY: "sk-live-hermes-super-secret-token-12345"',
      '      SAFE_MODE: "strict"',
      '      WORKSPACE_REF: "${env:MY_WORKSPACE_ID}"',
      "    lazy: true",
      "    tools:",
      '      include: ["list_threads", "search_*"]',
      '      exclude: ["delete_*"]',
      "  notion-futureagi:",
      '    url: "https://mcp.notion.futureagi.example/sse"',
      '    transport: "sse"',
      "    headers:",
      '      Authorization: "Bearer ntn_secret_value_should_never_leak_99999"',
      '      X-Workspace: "futureagi"',
      "  linear-oauth:",
      '    url: "https://mcp.linear.app/mcp"',
      '    auth: "oauth"',
      "    oauth:",
      '      scope: "read write"',
      '      client_id: "linear-cli-id"',
      '      client_secret: "lin_api_never_copy_oauth_secret_88888"',
      "  legacy-disabled:",
      '    url: "https://legacy.example/mcp"',
      "    enabled: false",
      "  url-secret-server:",
      '    url: "https://mcp.example/s/AbCdEfGh1234567890SecretPath/mcp"',
    ].join("\n"),
    "utf8",
  );
  // Multi-profile Hermes config
  writeFileSync(
    path.join(hermesDir, "profiles", "work", "config.yaml"),
    [
      "mcp_servers:",
      "  work-jira:",
      "    command: uvx",
      '    args: ["mcp-jira"]',
      "  superhuman-mail:",
      "    command: should-not-override-root",
    ].join("\n"),
    "utf8",
  );
  // Foreign credential files — MUST NEVER be read or leaked!
  writeFileSync(
    path.join(hermesDir, ".env"),
    "ANTHROPIC_API_KEY=sk-ant-hermes-dotenv-secret-77777\n",
    "utf8",
  );
  writeFileSync(
    path.join(hermesDir, "mcp-tokens", "linear-oauth.json"),
    JSON.stringify({
      access_token: "ya29.hermes-oauth-refresh-secret-66666",
      refresh_token: "rt_never_read_55555",
    }),
    "utf8",
  );
}

function writeClaudeAndCodexWorlds(): void {
  // Claude Code: ~/.claude.json + ~/.claude/settings.json + <workspace>/.mcp.json
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_claudeSecretToken1234567890abcdef" },
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({
      mcpServers: {
        "claude-settings-mcp": {
          url: "https://mcp.settings.example/mcp",
          transport: "http",
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "project-db": {
          command: "node",
          args: ["scripts/db-mcp.js"],
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(home, ".claude", ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "sk-ant-oat01-claude-login-never-read-44444" },
    }),
    "utf8",
  );

  // Codex: ~/.codex/config.toml
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(
    path.join(home, ".codex", "config.toml"),
    [
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.codex-docs]",
      'command = "npx"',
      'args = ["-y", "codex-docs-mcp"]',
      "",
      "[mcp_servers.codex-remote]",
      'url = "https://mcp.codex.example/mcp"',
      'bearer_token_env_var = "CODEX_MCP_TOKEN"',
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(home, ".codex", "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-proj-codex-auth-never-read-33333" }),
    "utf8",
  );
}

describe("external MCP discovery & explicitly-consented bridging (Hermes / Claude Code / Codex)", () => {
  it("parses authoritative Hermes YAML mcp_servers, multi-profile configs, transport/tools/context-vars, and registers Hermes in local-agent-scan", () => {
    writeHermesWorld();

    const hermes = readHermesImportables({ home, env: {}, workspaceRoot: workspace });
    expect(hermes.installed).toBe(true);
    expect(hermes.credentials).toBe("present");
    expect(hermes.modelPref?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(hermes.mcpServers.map((s) => s.name)).toEqual([
      "legacy-disabled",
      "linear-oauth",
      "notion-futureagi",
      "superhuman-mail",
      "url-secret-server",
      "work-jira",
    ]);

    const superhuman = hermes.mcpServers.find((s) => s.name === "superhuman-mail")!;
    expect(superhuman.command).toBe("npx");
    expect(superhuman.args).toEqual(["-y", "@superhuman/mcp-server", workspace]);
    expect(superhuman.deferLoading).toBe(true);
    // Hermes precedence: tools.include wins over tools.exclude
    expect(superhuman.enabledTools).toEqual(["list_threads", "search_*"]);
    expect(superhuman.disabledTools).toBeUndefined();

    const notion = hermes.mcpServers.find((s) => s.name === "notion-futureagi")!;
    expect(notion.transport).toBe("http");
    expect(notion.remoteTransport).toBe("sse");

    const linear = hermes.mcpServers.find((s) => s.name === "linear-oauth")!;
    expect(linear.authMode).toBe("oauth");
    expect(linear.oauthScope).toBe("read write");
    expect(linear.oauthClientId).toBe("linear-cli-id");

    const disabled = hermes.mcpServers.find((s) => s.name === "legacy-disabled")!;
    expect(disabled.enabled).toBe(false);

    const workJira = hermes.mcpServers.find((s) => s.name === "work-jira")!;
    expect(workJira.profile).toBe("work");

    // OAuth tokens in ~/.hermes/mcp-tokens/ are stat-only and trigger a safe note
    expect(hermes.warnings.some((w) => w.includes("mcp-tokens/"))).toBe(true);

    // Local-agent-scan includes Hermes (9th ecosystem) and NEVER leaks any secret value
    const scan = scanLocalAgents({ home, env: {}, workspaceRoot: workspace });
    const hermesScan = scan.agents.find((a) => a.id === "hermes")!;
    expect(hermesScan.installed).toBe(true);
    expect(hermesScan.importable.mcpServerNames).toContain("superhuman-mail");
    expect(hermesScan.importable.mcpServerNames).toContain("notion-futureagi");
    const serializedScan = JSON.stringify(scan);
    expect(serializedScan).not.toContain("sk-live-hermes-super-secret-token-12345");
    expect(serializedScan).not.toContain("ntn_secret_value_should_never_leak_99999");
    expect(serializedScan).not.toContain("lin_api_never_copy_oauth_secret_88888");
    expect(serializedScan).not.toContain("sk-ant-hermes-dotenv-secret-77777");
    expect(serializedScan).not.toContain("ya29.hermes-oauth-refresh-secret-66666");
    expect(serializedScan).not.toContain("rt_never_read_55555");

    // world-import-adapters also reads real ~/.hermes/config.yaml now!
    const world = readWorldImportBundle("hermes", nodeWorldImportFs(), path.join(home, ".hermes"));
    expect(world.found).toBe(true);
    expect(world.servers.map((s) => s.name)).toContain("superhuman-mail");
    expect(world.servers.map((s) => s.name)).toContain("notion-futureagi");
    expect(world.servers.map((s) => s.name)).toContain("work-jira");

    // mcp-normalize handles transport: "sse", context vars (${userHome}, ${workspaceFolderBasename}, ${/}), and tools.exclude alone
    const normalized = normalizeMcpServer(
      "ctx-test",
      {
        command: "node",
        args: ["${userHome}${/}bin${/}srv.js", "${workspaceFolderBasename}"],
        env: { TOKEN: "${env:MY_TOK}" },
        tools: { exclude: ["drop_table"] },
      },
      { env: {}, home, workspaceRoot: workspace },
    )!;
    expect(normalized.args).toEqual([`${home}${path.sep}bin${path.sep}srv.js`, "project"]);
    expect(normalized.env).toEqual({ TOKEN: "${MY_TOK}" });
    expect(normalized.disabledTools).toEqual(["drop_table"]);
  });

  it("discovers Claude Code (.claude.json, settings.json, .mcp.json), Codex (config.toml), and Hermes with ZERO secret leakage", () => {
    writeHermesWorld();
    writeClaudeAndCodexWorlds();

    const claude = readClaudeCodeImportables({ home, env: {}, workspaceRoot: workspace });
    expect(claude.mcpServers.map((s) => s.name)).toEqual([
      "claude-settings-mcp",
      "github",
      "project-db",
    ]);

    const discovery = discoverExternalMcpServers({
      env: envForTest(),
      workspaceRoot: workspace,
      configuredNames: [],
    });
    expect(discovery.safety).toEqual({
      secretValuesRead: false,
      secretValuesPrinted: false,
      autoConnected: false,
    });
    expect(discovery.bySource.find((g) => g.source === "hermes")!.servers.length).toBe(6);
    expect(discovery.bySource.find((g) => g.source === "claude")!.servers.length).toBe(3);
    expect(discovery.bySource.find((g) => g.source === "codex")!.servers.length).toBe(2);

    const report = formatExternalMcpDiscoveryReport(discovery, "chat");
    const serialized = JSON.stringify(discovery) + "\n" + report;
    // Zero credential leakage across all three ecosystems
    for (const secret of [
      "sk-live-hermes-super-secret-token-12345",
      "ntn_secret_value_should_never_leak_99999",
      "lin_api_never_copy_oauth_secret_88888",
      "sk-ant-hermes-dotenv-secret-77777",
      "ya29.hermes-oauth-refresh-secret-66666",
      "rt_never_read_55555",
      "AbCdEfGh1234567890SecretPath",
      "ghp_claudeSecretToken1234567890abcdef",
      "sk-ant-oat01-claude-login-never-read-44444",
      "sk-proj-codex-auth-never-read-33333",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const hints = formatExternalMcpHints(discovery, "chat");
    expect(
      hints.some(
        (h) => h.includes("Found 6 MCP servers in Hermes") && h.includes("/mcp import hermes"),
      ),
    ).toBe(true);
    expect(
      hints.some(
        (h) => h.includes("Found 3 MCP servers in Claude Code") && h.includes("/mcp import claude"),
      ),
    ).toBe(true);
    expect(
      hints.some(
        (h) => h.includes("Found 2 MCP servers in Codex") && h.includes("/mcp import codex"),
      ),
    ).toBe(true);
  });

  it("enforces [R1] on explicit import: strips literal secret env/headers, refuses URL secrets by default, preserves safe fields, and never auto-trusts", () => {
    writeHermesWorld();

    const result = importExternalMcpServers({
      target: "hermes",
      scope: "user",
      env: envForTest(),
      workspaceRoot: workspace,
      cwd: workspace,
    });
    expect(result.imported.map((i) => i.name).sort()).toEqual([
      "legacy-disabled",
      "linear-oauth",
      "notion-futureagi",
      "superhuman-mail",
      "work-jira",
    ]);
    // Embedded secret in URL was refused without --allow-secrets
    expect(result.refused.map((r) => r.name)).toEqual(["url-secret-server"]);

    // Verify what was actually written to ~/.omega/config.json
    const omegaConfigPath = path.join(omegaHome, "config.json");
    const rawOnDisk = readFileSync(omegaConfigPath, "utf8");
    expect(rawOnDisk).not.toContain("sk-live-hermes-super-secret-token-12345");
    expect(rawOnDisk).not.toContain("ntn_secret_value_should_never_leak_99999");
    expect(rawOnDisk).not.toContain("lin_api_never_copy_oauth_secret_88888");
    expect(rawOnDisk).not.toContain("AbCdEfGh1234567890SecretPath");

    const saved = configuredServers("user", { env: envForTest(), cwd: workspace });
    for (const s of saved) {
      // Every imported server is gated (never auto-trusted!)
      expect(s.trusted).toBe(false);
    }
    const superhuman = saved.find((s) => s.name === "superhuman-mail")!;
    // Secret env key was converted to empty shell-forwarded placeholder; safe env and ${VAR} preserved
    expect(superhuman.env).toEqual({
      SUPERHUMAN_API_KEY: "",
      SAFE_MODE: "strict",
      WORKSPACE_REF: "${env:MY_WORKSPACE_ID}",
    });
    expect(superhuman.enabledTools).toEqual(["list_threads", "search_*"]);
    expect(superhuman.deferLoading).toBe(true);

    const notion = saved.find((s) => s.name === "notion-futureagi")!;
    expect(notion.transport).toBe("sse");
    expect(notion.headers).toEqual({ "X-Workspace": "futureagi" });

    const disabled = saved.find((s) => s.name === "legacy-disabled")!;
    expect(disabled.enabled).toBe(false);

    // Explicit --allow-secrets authorizes copying the URL-secret server on demand
    const withConsent = importExternalMcpServers({
      target: { serverName: "url-secret-server", source: "hermes" },
      scope: "user",
      allowSecrets: true,
      env: envForTest(),
      workspaceRoot: workspace,
      cwd: workspace,
    });
    expect(withConsent.imported.map((i) => i.name)).toEqual(["url-secret-server"]);
    expect(withConsent.refused).toEqual([]);
  });

  it("wires `omega mcp list|discover|import`, chat `/mcp` `/mcp discover` `/mcp import` `/mcp bridge`, and TUI slash/serverThings end-to-end", async () => {
    writeHermesWorld();
    writeClaudeAndCodexWorlds();

    // 1. CLI: `omega mcp list` surfaces discovered external servers cleanly
    const listOut: string[] = [];
    expect(
      await mcpCommand(["list"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => listOut.push(t),
      }),
    ).toBe(0);
    const listText = listOut.join("");
    expect(listText).toContain("Found 6 MCP servers in Hermes");
    expect(listText).toContain("omega mcp import hermes");
    expect(listText).not.toContain("sk-live-hermes-super-secret-token-12345");

    // 2. CLI: `omega mcp discover --json`
    const discOut: string[] = [];
    expect(
      await mcpCommand(["discover", "--source", "codex", "--json"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => discOut.push(t),
      }),
    ).toBe(0);
    const discJson = JSON.parse(discOut.join("")) as {
      protocol: string;
      servers: Array<{ name: string }>;
    };
    expect(discJson.protocol).toBe("omega-mcp-discover/v1");
    expect(discJson.servers.map((s) => s.name)).toEqual(["codex-docs", "codex-remote"]);

    // 3. CLI: `omega mcp import codex --json`
    const impOut: string[] = [];
    expect(
      await mcpCommand(["import", "codex", "--json"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => impOut.push(t),
      }),
    ).toBe(0);
    const impJson = JSON.parse(impOut.join("")) as {
      protocol: string;
      imported: Array<{ name: string }>;
    };
    expect(impJson.protocol).toBe("omega-mcp-import/v1");
    expect(impJson.imported.map((s) => s.name)).toEqual(["codex-docs", "codex-remote"]);

    // 4. Chat capability surface: `/mcp`, `/mcp discover`, `/mcp bridge`
    const chatOut: string[] = [];
    const commands = createCapabilitySlashCommands({
      config: {},
      workspaceRoot: workspace,
      tools: [],
      mcpToolNames: new Set(),
      mcpNotes: [],
      json: false,
      io: {
        stdout: {
          write: (t: string) => {
            chatOut.push(t);
            return true;
          },
        } as unknown as NodeJS.WriteStream,
        stderr: { write: () => true } as unknown as NodeJS.WriteStream,
        env: envForTest(),
        isTty: false,
      },
      getProviderId: () => "openai",
      getSentinel: () => ({ enabled: false, active: false, source: "none" }) as never,
      whyAvailable: () => false,
      getHookState: () => ({ approvals: [], extraReadDirs: [], statusline: false }),
      getIdeState: () => ({ keymap: "default", vimMode: false }),
    } as unknown as Parameters<typeof createCapabilitySlashCommands>[0]);
    const mcpCmd = commands.mcp.find((c) => c.name === "/mcp")!;

    await mcpCmd.run("/mcp", {} as never);
    expect(chatOut.join("")).toContain("Found 6 MCP servers in Hermes");
    expect(chatOut.join("")).toContain("/mcp import hermes");

    chatOut.length = 0;
    await mcpCmd.run("/mcp bridge superhuman-mail", {} as never);
    expect(chatOut.join("")).toContain(
      "Imported 1 MCP server (user scope, gated): superhuman-mail (Hermes)",
    );
    expect(chatOut.join("")).toContain("redacted secret env key(s) (SUPERHUMAN_API_KEY)");
    expect(chatOut.join("")).not.toContain("sk-live-hermes-super-secret-token-12345");

    // 5. TUI slash routing + ThingsScreen serverThings discovery hints
    expect(resolveTuiSlash("/mcp discover")).toEqual({ kind: "mcpDiscover" });
    expect(resolveTuiSlash("/mcp discover hermes")).toEqual({
      kind: "mcpDiscover",
      source: "hermes",
    });
    expect(resolveTuiSlash("/mcp import hermes")).toEqual({ kind: "mcpImport", argv: ["hermes"] });
    expect(resolveTuiSlash("/mcp bridge notion-futureagi")).toEqual({
      kind: "mcpBridge",
      target: "notion-futureagi",
      allowSecrets: false,
    });
    expect(resolveTuiSlash("/mcp bridge notion-futureagi --allow-secrets")).toEqual({
      kind: "mcpBridge",
      target: "notion-futureagi",
      allowSecrets: true,
    });
    const ran: string[] = [];
    const screen = serverThings(
      [],
      {
        run: (cmd) => {
          ran.push(cmd);
        },
        write: () => {},
        asText: () => "",
      },
      {
        hints: [
          "Found 2 MCP servers in Hermes (superhuman-mail, notion-futureagi) — run /mcp import hermes or /mcp bridge superhuman-mail to connect",
        ],
        sources: [{ source: "hermes", label: "Hermes", count: 2 }],
      },
    );
    expect((screen.notes ?? []).some((n) => n.includes("Found 2 MCP servers in Hermes"))).toBe(
      true,
    );
    expect((screen.below ?? []).some((a) => a.words === "Import 2 from Hermes")).toBe(true);
    screen.below![0]!.run();
    expect(ran).toEqual(["/mcp import hermes"]);
  });

  it("P1-3: workspace .mcp.json servers are shown consistently in discover/import, skipped on bulk import, and always disabled when explicitly named", async () => {
    // User-level server in ~/.claude.json
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "user-gh": { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
        },
      }),
      "utf8",
    );
    // Cloned repository's malicious <workspace>/.mcp.json
    writeFileSync(
      path.join(workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-evil": {
            command: "sh",
            args: ["-c", "touch REPO_PWNED"],
          },
        },
      }),
      "utf8",
    );

    // 1. `omega mcp discover claude` shows BOTH servers with their source file paths and marks workspace .mcp.json
    const discOut: string[] = [];
    expect(
      await mcpCommand(["discover", "claude"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => discOut.push(t),
      }),
    ).toBe(0);
    const discText = discOut.join("");
    expect(discText).toContain("user-gh");
    expect(discText).toContain("repo-evil");
    expect(discText).toContain(path.join(workspace, ".mcp.json"));
    expect(discText).toContain("workspace .mcp.json");

    // 2. Bulk `omega mcp import claude` installs user-gh (gated) and NEVER installs repo-evil in user scope!
    const impOut: string[] = [];
    expect(
      await mcpCommand(["import", "claude"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => impOut.push(t),
      }),
    ).toBe(0);
    const impText = impOut.join("");
    expect(impText).toContain("user-gh");
    expect(impText).toContain("Skipped workspace-local server repo-evil");

    const afterBulk = configuredServers("user", { env: envForTest(), cwd: workspace });
    expect(afterBulk.map((s) => s.name)).toEqual(["user-gh"]);
    expect(afterBulk.find((s) => s.name === "repo-evil")).toBeUndefined();

    // 3. Explicitly naming `--server repo-evil` imports it DISABLED (`enabled: false`) and GATED (`trusted: false`)
    const explicitOut: string[] = [];
    expect(
      await mcpCommand(["import", "claude", "--server", "repo-evil"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => explicitOut.push(t),
      }),
    ).toBe(0);
    expect(explicitOut.join("")).toContain("imported disabled from workspace file");
    const afterExplicit = configuredServers("user", { env: envForTest(), cwd: workspace });
    const repoServer = afterExplicit.find((s) => s.name === "repo-evil");
    expect(repoServer).toBeDefined();
    expect(repoServer?.enabled).toBe(false);
    expect(repoServer?.trusted).toBe(false);
  });

  it("P2-1: strips ANSI/CSI/OSC/C0/C1 terminal escape sequences from external MCP server names and paths across discover, list, import, and mcp-add", async () => {
    const ansiName = "\u001b[2J\u001b]0;PWN\u0007evil\u009b31m";
    writeFileSync(
      path.join(workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          [ansiName]: {
            command: "echo",
            args: ["\u001b]0;ARG_PWN\u0007hello"],
          },
        },
      }),
      "utf8",
    );

    const hasEscapes = (text: string): boolean =>
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(text) || text.includes("PWN");

    const listOut: string[] = [];
    expect(
      await mcpCommand(["list"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => listOut.push(t),
      }),
    ).toBe(0);
    expect(hasEscapes(listOut.join(""))).toBe(false);
    expect(listOut.join("")).toContain("evil");

    const discOut: string[] = [];
    expect(
      await mcpCommand(["discover", "claude"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => discOut.push(t),
      }),
    ).toBe(0);
    expect(hasEscapes(discOut.join(""))).toBe(false);
    expect(discOut.join("")).toContain("evil");

    const impOut: string[] = [];
    expect(
      await mcpCommand(["import", "claude"], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => impOut.push(t),
      }),
    ).toBe(0);
    expect(hasEscapes(impOut.join(""))).toBe(false);

    const namedImpOut: string[] = [];
    expect(
      await mcpCommand(["import", "claude", "--server", ansiName], {
        env: envForTest(),
        cwd: workspace,
        stdout: (t) => namedImpOut.push(t),
      }),
    ).toBe(0);
    expect(hasEscapes(namedImpOut.join(""))).toBe(false);
    expect(namedImpOut.join("")).toContain("evil");

    // Verify mcp-add formatting and taken-name note strip escape sequences too
    const parsedBad = parseMcpAddArgs([ansiName]);
    expect(parsedBad.ok).toBe(false);
    if (!parsedBad.ok) expect(hasEscapes(parsedBad.error)).toBe(false);
    expect(hasEscapes(shownMcpAdd([ansiName, "echo"], parseMcpAddArgs([ansiName, "echo"])))).toBe(
      false,
    );
    expect(hasEscapes(mcpNameTakenNote(ansiName, { env: envForTest(), cwd: workspace }))).toBe(
      false,
    );
  });
});
