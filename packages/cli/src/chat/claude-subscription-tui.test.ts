// F-L04-03, decision D1: the chat TUI's login paths never import a Claude Code login, and its menu
// describes the Anthropic choice as what it does (the Console, for an API key). Pure functions with
// injected readers; no Keychain, file or network access.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import type { ConnectCredential } from "../connect/store.js";
import { buildImportPlan } from "../import/index.js";
import { foundLoginHint, reuseExistingLogin, type AuthActionDeps } from "./auth-actions.js";
import { detectReusableLogins } from "./reusable-login.js";
import { AUTH_METHODS } from "./tui/components/AuthOverlay.js";

describe("chat TUI login and Claude", () => {
  it("reuse never stores a Claude Code login, even when one is readable, and points at the Claude Code route", async () => {
    const stored: ConnectCredential[] = [];
    const deps = {
      setCredential: async (credential: ConnectCredential) => { stored.push(credential); },
      readClaude: async () => ({
        ok: true,
        credential: { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("sk-ant-oat01-X", "x"), source: "reuse" },
        origin: "fixture"
      }),
      readCodex: async () => ({ ok: false, reason: "no Codex login at fixture" })
    } as unknown as AuthActionDeps;
    const result = await reuseExistingLogin(deps);
    expect(stored).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("--provider claude-code");
  });

  it("the menu's Anthropic browser choice says it opens the Anthropic Console for an API key", () => {
    const entry = AUTH_METHODS.find((method) => method.method === "browser-anthropic");
    expect(entry?.hint).toMatch(/Anthropic Console/);
    expect(entry?.hint).toMatch(/API key/);
    expect(`${entry?.label} ${entry?.hint}`).not.toMatch(/subscription/i);
  });

  it("a Claude Code credentials file is not offered as a login to reuse", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-claude-tui-"));
    try {
      mkdirSync(path.join(home, ".claude"));
      writeFileSync(path.join(home, ".claude", ".credentials.json"), '{"claudeAiOauth":{}}');
      expect(detectReusableLogins({ home, codexHome: path.join(home, "no-codex") })).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("/import agents names the Claude Code route for a Claude Code login, not reuse via /login", () => {
    expect(foundLoginHint("claude-code")).not.toContain("/login");
    expect(foundLoginHint("claude-code")).toContain("omega code-worker chat --provider claude-code");
    expect(foundLoginHint("codex")).toBe("login found (/login does not reuse it; omega auth login --openai --reuse imports it)");
  });

  it("an import plan never reuses a Claude Code login", () => {
    const plan = buildImportPlan(
      [{ id: "claude-code", displayName: "Claude Code", installed: true, configDir: "/home/.claude", credentials: "present", mcpServers: [], instructions: [], subagents: 0, warnings: [] }],
      { agents: [{ id: "claude-code", credentials: true }] }
    );
    expect(plan.actions).toEqual([]);
  });
});
