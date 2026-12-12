import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { LIVE_CHECK_MODELS_URLS } from "../providers/live-key-check.js";
import { multiProviderLoginCommand, subscribeCliCommand } from "../auth/cli-commands.js";
import { inspectFastAuthStatus } from "../startup-fast-path.js";
import { checkProjectHooksConfig } from "../doctor/checks.js";
import { memoryCommand } from "../memory-command.js";
import { experimentCommand } from "../experiment-command.js";
import { formatUnknownChatTuiFlagError } from "../chat-command/tui-routing.js";
import { refuseUnknownChatBackend } from "../chat-command/unknown-backend-refusal.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import { createDirectoryTrustLineCommand } from "./directory-trust-line-command.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import { offlineSlashRefusal } from "./tui/backend-bridge.js";
import { createModelSlashCommands } from "./model-surface.js";
import { resolveTuiSlash } from "./tui/slash.js";
import { handleSaveLatestAssistant } from "./context-files.js";
import { forgetUserFactsReport } from "./memory-operator.js";
import { FileMemoryStore, LocalSandbox } from "@omega/core";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function* emptyStdin(): AsyncIterable<string> {}

function captureIo(env?: NodeJS.ProcessEnv) {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (chunk: string) => { out += chunk; return true; } },
      stderr: { write: (chunk: string) => { err += chunk; return true; } },
      stdin: emptyStdin(),
      ...(env !== undefined ? { env } : {})
    },
    out: () => out,
    err: () => err
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI and TUI hardening regressions", () => {
  it("preserves custom providers entries and creates a backup when updating OMEGA_PROVIDERS_FILE", async () => {
    const dir = makeTempDir("omega-prov-store-");
    const providersFile = path.join(dir, "custom-providers.json");
    const customConfig = {
      providers: [
        { id: "local-llama", baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: "LOCAL_KEY", defaultModel: "llama3" }
      ],
      customMeta: "keep-me"
    };
    writeFileSync(providersFile, JSON.stringify(customConfig, null, 2), { encoding: "utf8", mode: 0o600 });

    const store = new OmegaProviderStore({ env: { OMEGA_PROVIDERS_FILE: providersFile } });
    expect(store.file).toBe(providersFile);
    await store.addAccount({
      providerId: "openai",
      authMethod: "api-key",
      label: "work",
      material: { kind: "api-key", secret: new RedactedSecret("sk-test-secret-value-123456", "openai") }
    });

    expect(existsSync(`${providersFile}.bak`)).toBe(true);
    const updated = JSON.parse(readFileSync(providersFile, "utf8")) as Record<string, unknown>;
    expect(updated["providers"]).toEqual(customConfig.providers);
    expect(updated["customMeta"]).toBe("keep-me");
    const view = await store.list();
    expect(view.accounts.some((a) => a.providerId === "openai")).toBe(true);
  });

  it("handles --help before reading env keys in multi-provider login", async () => {
    const home = makeTempDir("omega-login-help-");
    const cap = captureIo({ OMEGA_HOME: home, OPENAI_API_KEY: "sk-should-not-be-stored" });
    const code = await multiProviderLoginCommand(["--provider", "openai", "--help"], cap.io);
    expect(code).toBe(0);
    expect(cap.out()).toContain("Usage: omega login --provider");
    expect(existsSync(path.join(home, "providers.json"))).toBe(false);
  });

  it("includes openrouter live key check endpoint and marks unconfigured gateway as needs-auth", async () => {
    expect(LIVE_CHECK_MODELS_URLS.openrouter).toBe("https://openrouter.ai/api/v1/auth/key");
    const home = makeTempDir("omega-model-surface-");
    const cap = captureIo({ OMEGA_HOME: home });
    const cmds = createModelSlashCommands({
      io: cap.io,
      json: true,
      getModel: () => "echo",
      getProviderId: () => "echo",
      getBackend: () => "echo",
      isSwitchable: () => false,
      switchModel: async () => ({ ok: false, reason: "test" })
    });
    await cmds.models.run("/models --json", undefined as never);
    const parsed = JSON.parse(cap.out().trim()) as { model: { catalog: Array<{ backend: string; availability: string; loginCommand: string }> } };
    const gateway = parsed.model.catalog.find((r) => r.backend === "gateway");
    expect(gateway?.availability).toBe("needs-auth");
    expect(gateway?.loginCommand).toContain("AGENTCC_API_KEY");
  });

  it("respects OMEGA_PROFILE and reads providers.json accounts in fast auth status", async () => {
    const home = makeTempDir("omega-fast-profile-");
    const env = { OMEGA_HOME: home, OMEGA_PROFILE: "staging" };
    const store = new OmegaProviderStore({ env: { OMEGA_HOME: path.join(home, "profiles", "staging") } });
    await store.addAccount({
      providerId: "openrouter",
      authMethod: "api-key",
      label: "staging-or",
      material: { kind: "api-key", secret: new RedactedSecret("sk-or-v1-fixture-key", "openrouter") }
    });
    const status = inspectFastAuthStatus(env);
    expect(status.vendors.some((v) => v.vendor === "openrouter" && v.configured)).toBe(true);
  });

  it("reports configured project hooks in directory trust inventory and flags invalid hooks in doctor", async () => {
    const workspace = makeTempDir("omega-hooks-check-");
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".omega", "hooks.json"),
      JSON.stringify({
        PreToolUse: [{ type: "command", command: "/usr/bin/true" }]
      }),
      "utf8"
    );

    const inv = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env: {} });
    const hooksGroup = inv.groups.find((g) => g.kind === "hooks");
    expect(hooksGroup?.items.length ?? 0).toBeGreaterThan(0);
    expect(hooksGroup?.note ?? "").not.toContain("reads no hooks");

    const invalidCheck = checkProjectHooksConfig({
      exists: true,
      parsed: { DoesNotExist: [{ type: "command", command: "/usr/bin/true" }] }
    });
    expect(invalidCheck?.status).toBe("fail");
    expect(invalidCheck?.measured).toContain("ignored");
  });

  it("erases derived consolidated memory records when forgetting a fact", async () => {
    const dir = makeTempDir("omega-forget-derived-");
    const store = new FileMemoryStore(path.join(dir, "memory.json"));
    const original = await store.put({
      scope: "workspace",
      workspaceId: "proj-1",
      kind: "preference",
      content: "User preference: cobalt-lantern-42",
      tags: [],
      importance: 0.8,
      metadata: { source: "user-fact" }
    });
    await store.put({
      scope: "workspace",
      workspaceId: "proj-1",
      kind: "procedural",
      content: "Consolidated rule: always use cobalt-lantern-42 for builds",
      tags: [],
      importance: 0.8,
      metadata: { source: "dreaming-engine", sourceIds: [original.id] }
    });

    const report = await forgetUserFactsReport(store, "cobalt-lantern-42", {
      projectId: "proj-1",
      sessionId: "sess-1",
      agentId: "chat"
    });
    expect(report.erased).toHaveLength(2);
    const remaining = await store.list("workspace");
    expect(remaining).toHaveLength(0);
  });

  it("honors --as-of in omega memory search and exits 2 on invalid dates", async () => {
    const dir = makeTempDir("omega-mem-asof-");
    const storeFile = path.join(dir, "mem.json");
    const store = new FileMemoryStore(storeFile);
    await store.put({
      scope: "workspace",
      workspaceId: "probe",
      kind: "semantic",
      content: "skylab-mint-planet alpha",
      tags: [],
      importance: 0.7
    });

    const pastCap = captureIo();
    const pastCode = await memoryCommand(
      ["search", "--store", storeFile, "--workspace-id", "probe", "--query", "skylab-mint-planet", "--as-of", "2000-01-01", "--json"],
      pastCap.io
    );
    expect(pastCode).toBe(0);
    const pastParsed = JSON.parse(pastCap.out()) as { count: number };
    expect(pastParsed.count).toBe(0);

    const badCap = captureIo();
    const badCode = await memoryCommand(
      ["search", "--store", storeFile, "--workspace-id", "probe", "--query", "skylab-mint-planet", "--as-of", "not-a-date", "--json"],
      badCap.io
    );
    expect(badCode).toBe(2);
  });

  it("preserves JSON contract for /trust, unknown --backend piped refusal, and one-shot startup-unknown-backend cause", async () => {
    const workspace = makeTempDir("omega-json-contract-");
    const home = makeTempDir("omega-json-home-");

    const trustCap = captureIo({ OMEGA_HOME: home });
    const trustCmd = createDirectoryTrustLineCommand({
      io: trustCap.io,
      workspaceRoot: workspace,
      isTty: false,
      json: true
    });
    await trustCmd.run("/trust", undefined);
    const trustJson = JSON.parse(trustCap.out().trim()) as { trust: { status: string } };
    expect(trustJson.trust.status).toBe("terminal-required");

    const backendCap = captureIo({ OMEGA_HOME: home });
    const refusedCode = refuseUnknownChatBackend(["--json", "--backend", "not-a-real-backend"], {
      stdout: backendCap.io.stdout,
      workspace,
      env: { OMEGA_HOME: home }
    });
    expect(refusedCode).toBe(2);
    const backendJson = JSON.parse(backendCap.out().trim()) as { ok: boolean; cause: string };
    expect(backendJson.ok).toBe(false);
    expect(backendJson.cause).toBe("startup-unknown-backend");

    const startup = await resolveChatStartupRuntime(["--json", "--backend", "not-a-real-backend"], {
      workspace,
      env: { OMEGA_HOME: home },
      isTty: false
    });
    expect(startup.ok).toBe(false);
    if (!startup.ok) {
      expect(startup.context.liveTerminalUx.reason).toBe("startup-unknown-backend");
      expect(startup.context.guidance?.cause).toBe("startup-unknown-backend");
    }
  });

  it("refuses session-mutating and shell-running commands in offline startup-failure bridge while keeping diagnostics", () => {
    for (const cmd of ["/model gpt-4o", "/mode plan", "/browser approve", "/add foo.ts", "/approve ls", "/add-dir /tmp", "/goal x", "/agent dev", "/run sleep 1"]) {
      expect(offlineSlashRefusal(cmd), cmd).toContain("never started");
    }
    expect(offlineSlashRefusal("/doctor")).toBeUndefined();
    expect(offlineSlashRefusal("/status --json")).toBeUndefined();
  });

  it("fixes CLI help consistency for experiment run --help, subscribe --plan, and unknown chat flag list", async () => {
    const expCap = captureIo();
    expect(await experimentCommand(["run", "--help"], expCap.io)).toBe(0);
    expect(expCap.out()).toContain("omega experiment run");

    const subCap = captureIo({ OMEGA_HOME: makeTempDir("omega-sub-") });
    expect(await subscribeCliCommand(["--plan", "team", "--offline", "--json"], subCap.io)).toBe(0);
    const subJson = JSON.parse(subCap.out()) as { ok: boolean; selectedPlan: string; plans: Array<{ id: string }> };
    expect(subJson.ok).toBe(true);
    expect(subJson.selectedPlan).toBe("team");
    expect(subJson.plans.map((p) => p.id)).toEqual(["team"]);

    const unknownFlagText = formatUnknownChatTuiFlagError(["--does-not-exist"]);
    expect(unknownFlagText).not.toContain("--spend-default-ceiling");
    expect(unknownFlagText).not.toContain("--spend-max-tokens");
    expect(unknownFlagText).not.toContain("--spend-max-usd");
    expect(unknownFlagText).not.toContain("--spend-warn");
  });

  it("refuses unknown arguments on /undo and /redo and prevents silent /save overwrites without --force", async () => {
    expect(resolveTuiSlash("/undo").kind).toBe("undo");
    expect(resolveTuiSlash("/undo --help").kind).toBe("usage");
    expect(resolveTuiSlash("/redo --bogus").kind).toBe("usage");

    const dir = makeTempDir("omega-save-guard-");
    const existing = path.join(dir, "reply.md");
    writeFileSync(existing, "ORIGINAL_CONTENT", "utf8");
    const sandbox = new LocalSandbox(dir);
    const cap = captureIo();
    await handleSaveLatestAssistant("reply.md", "NEW_CONTENT", sandbox, cap.io, true);
    expect(JSON.parse(cap.out().trim())).toMatchObject({ save: { ok: false, reason: "file_exists" } });
    expect(readFileSync(existing, "utf8")).toBe("ORIGINAL_CONTENT");

    const capForce = captureIo();
    await handleSaveLatestAssistant("reply.md", "NEW_CONTENT", sandbox, capForce.io, true, { force: true });
    expect(JSON.parse(capForce.out().trim())).toMatchObject({ save: { ok: true } });
    expect(readFileSync(existing, "utf8")).toBe("NEW_CONTENT");
  });
});
