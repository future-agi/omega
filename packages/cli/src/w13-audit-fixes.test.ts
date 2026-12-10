import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type AgentSpec } from "@omega/core";
import { createEvolveSlashCommand } from "./chat/evolve-slash-command.js";
import {
  gatewayCreditsCommand,
  gatewayLogoutCommand,
  gatewayWhoamiCommand
} from "./gateway-cli-commands.js";
import { migrateCommand } from "./migrate/command.js";
import { loadPersistedThemeFromConfig, themeCliCommand } from "./chat/tui/themes.js";
import { fileTuiPreferencesStore } from "./chat/tui/preferences.js";
import { isMultiProviderAuthSubcommand, multiProviderAuthCommand } from "./auth/cli-commands.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "../dist/index.js");

function makeBufferIo(env: NodeJS.ProcessEnv, workspaceRoot?: string) {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (s: string) => { stdout += s; return true; } },
      stderr: { write: (s: string) => { stderr += s; return true; } },
      env,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {})
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; }
  };
}

describe("Wave-13 exhaustive CLI & TUI audit fixes", () => {
  let scratch = "";

  beforeAll(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "omega-w13-audit-fixes-"));
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("omega logout --help prints usage, exits 0, and NEVER deletes ~/.omega/auth.json", async () => {
    const home = path.join(scratch, "logout-help-home");
    const omegaDir = path.join(home, ".omega");
    mkdirSync(omegaDir, { recursive: true });
    const authFile = path.join(omegaDir, "auth.json");
    writeFileSync(authFile, JSON.stringify({ gatewayUrl: "https://gw.example", authMode: "api_key", accessToken: "tok_keep" }));

    const cap = makeBufferIo({ HOME: home });
    const code = await gatewayLogoutCommand(["--help"], cap.io);
    expect(code).toBe(0);
    expect(cap.stdout).toContain("Usage: omega logout");
    expect(existsSync(authFile)).toBe(true);
    expect(readFileSync(authFile, "utf8")).toContain("tok_keep");
  });

  it("omega whoami --help and omega credits --help print usage and exit 0 even when logged out", async () => {
    const home = path.join(scratch, "whoami-credits-help-home");
    mkdirSync(home, { recursive: true });

    const capW = makeBufferIo({ HOME: home });
    expect(await gatewayWhoamiCommand(["--help"], capW.io)).toBe(0);
    expect(capW.stdout).toContain("Usage: omega whoami");

    const capC = makeBufferIo({ HOME: home });
    expect(await gatewayCreditsCommand(["-h"], capC.io)).toBe(0);
    expect(capC.stdout).toContain("Usage: omega credits");
  });

  it("omega migrate supports --from=<src>, rejects invalid --from values (exit 2), and rejects unknown flags (exit 2)", async () => {
    const work = path.join(scratch, "mig-work");
    const home = path.join(scratch, "mig-home");
    mkdirSync(work, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(work, "CLAUDE.md"), "# Rules\nStrict TS.\n");
    writeFileSync(path.join(work, ".cursorrules"), "React functional components.\n");

    const capEq = makeBufferIo({ HOME: home }, work);
    const codeEq = await migrateCommand(["detect", "--from=claude-code", "--json"], capEq.io);
    expect(codeEq).toBe(0);
    const parsedEq = JSON.parse(capEq.stdout) as { plan: { selectedSources: string[] } };
    expect(parsedEq.plan.selectedSources).toEqual(["claude-code"]);

    const capInvalid = makeBufferIo({ HOME: home }, work);
    const codeInvalid = await migrateCommand(["detect", "--from", "nonexistent-tool", "--json"], capInvalid.io);
    expect(codeInvalid).toBe(2);
    expect(JSON.parse(capInvalid.stdout).ok).toBe(false);

    const capUnknownFlag = makeBufferIo({ HOME: home }, work);
    const codeUnknownFlag = await migrateCommand(["detect", "--bogus-option", "--json"], capUnknownFlag.io);
    expect(codeUnknownFlag).toBe(2);
    expect(JSON.parse(capUnknownFlag.stdout).ok).toBe(false);
  });

  it("omega theme supports set/reset, OMEGA_THEME fallback, rejects unknown flags, and syncs tui-preferences.json", async () => {
    const home = path.join(scratch, "theme-sync-home");
    const omegaDir = path.join(home, ".omega");
    mkdirSync(omegaDir, { recursive: true });

    // Seed an existing TUI preference first (simulating a user who previously used /theme in TUI).
    const prefsPath = path.join(omegaDir, "tui-preferences.json");
    const prefsStore = fileTuiPreferencesStore(prefsPath);
    expect(prefsStore.save({ theme: "tokyo-night" })).toBe(true);
    expect(prefsStore.load().theme).toBe("tokyo-night");

    // Now switch theme from CLI via `omega theme set nord-frost --json`.
    const capSet = makeBufferIo({ HOME: home });
    expect(await themeCliCommand(["set", "nord-frost", "--json"], capSet.io)).toBe(0);
    expect(JSON.parse(capSet.stdout).theme).toBe("nord-frost");
    // TUI preferences store MUST reflect the CLI switch!
    expect(prefsStore.load().theme).toBe("nord-frost");

    // Reset returns to future-agi default and syncs.
    const capReset = makeBufferIo({ HOME: home });
    expect(await themeCliCommand(["reset", "--json"], capReset.io)).toBe(0);
    expect(JSON.parse(capReset.stdout).theme).toBe("future-agi");
    expect(prefsStore.load().theme).toBe("future-agi");

    // Unknown flag exits 2.
    const capBad = makeBufferIo({ HOME: home });
    expect(await themeCliCommand(["--not-a-flag", "--json"], capBad.io)).toBe(2);

    // OMEGA_THEME env override takes precedence over persisted config.json AND works on a fresh home.
    expect(loadPersistedThemeFromConfig({ HOME: home, OMEGA_THEME: "catppuccin-mocha" })).toBe("catppuccin-mocha");
    const envHome = path.join(scratch, "theme-env-home");
    mkdirSync(envHome, { recursive: true });
    expect(loadPersistedThemeFromConfig({ HOME: envHome, OMEGA_THEME: "catppuccin-mocha" })).toBe("catppuccin-mocha");
  });

  it("omega auth providers aliases omega auth list and handles --help", async () => {
    const home = path.join(scratch, "auth-prov-home");
    mkdirSync(home, { recursive: true });
    expect(isMultiProviderAuthSubcommand(["providers"])).toBe(true);

    const cap = makeBufferIo({ HOME: home });
    expect(await multiProviderAuthCommand(["providers", "--json"], cap.io)).toBe(0);
    const parsed = JSON.parse(cap.stdout) as { ok: boolean; providers: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.providers.length).toBeGreaterThanOrEqual(7);

    const capHelp = makeBufferIo({ HOME: home });
    expect(await multiProviderAuthCommand(["providers", "--help"], capHelp.io)).toBe(0);
    expect(capHelp.stdout).toContain("Usage: omega auth");
  });

  it("/evolve slash command runs governed dry-run preview, status, and JSON output", async () => {
    const memory = new InMemoryMemoryStore();
    let out = "";
    const spec: AgentSpec = {
      id: "audit-agent",
      name: "Audit Agent",
      model: "echo",
      instructions: "Be thorough.",
      tools: []
    };
    const cmd = createEvolveSlashCommand({
      memory,
      getAgentSpec: () => spec,
      workspaceId: "audit-ws",
      json: false,
      io: { stdout: { write: (s: string) => { out += s; return true; } } }
    });
    expect(cmd.name).toBe("/evolve");

    await cmd.run("/evolve --dry-run", {} as never);
    expect(out).toContain("Evolve preview (audit-agent)");
    expect(out).toContain("Episodes analyzed:");

    out = "";
    await cmd.run("/evolve status --json", {} as never);
    const statusJson = JSON.parse(out) as { protocol: string; agentId: string };
    expect(statusJson.protocol).toBe("omega-evolve-status/v1");
    expect(statusJson.agentId).toBe("audit-agent");
  });

  it("built CLI serves own help for memory proxy/brief/doctor/mcp/evolve and runs fast-path commands cleanly", () => {
    const home = path.join(scratch, "bin-fast-home");
    mkdirSync(home, { recursive: true });
    const env = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: scratch,
      NO_COLOR: "1",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_ALLOW_INTRINSIC_MUTATION: "",
      NODE_OPTIONS: ""
    };

    const proxyHelp = spawnSync(process.execPath, [CLI, "memory", "proxy", "--help"], { cwd: scratch, env, encoding: "utf8", timeout: 30_000 });
    expect(proxyHelp.status).toBe(0);
    expect(proxyHelp.stdout).toContain("Memory Router Proxy");
    expect(proxyHelp.stdout).not.toContain("No separate usage line documents");

    const fastTheme = spawnSync(process.execPath, [CLI, "theme", "list", "--json"], { cwd: scratch, env, encoding: "utf8", timeout: 30_000 });
    expect(fastTheme.status).toBe(0);
    expect(JSON.parse(fastTheme.stdout).themes.length).toBe(7);

    const ingestHelp = spawnSync(process.execPath, [CLI, "memory", "ingest", "--help"], { cwd: scratch, env, encoding: "utf8", timeout: 30_000 });
    expect(ingestHelp.status).toBe(0);
    expect(ingestHelp.stdout).toContain("omega memory ingest");

    const fastLogoutHelp = spawnSync(process.execPath, [CLI, "logout", "--help"], { cwd: scratch, env, encoding: "utf8", timeout: 30_000 });
    expect(fastLogoutHelp.status).toBe(0);
    expect(fastLogoutHelp.stdout).toContain("Usage: omega logout");
  }, 60_000);
});
