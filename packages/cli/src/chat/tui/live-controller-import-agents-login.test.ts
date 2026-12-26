import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as foreignReaders from "../../connect/foreign-readers.js";
import { createLiveTuiController } from "./live-controller.js";
import { AUTH_MENU_REUSABLE_LOGINS } from "./auth-menu-offers.js";
import { CUSTOM_MODEL_ENTRY, modelRowsForVendor } from "./model-catalog.js";

// Synthetic isolated homes only. The real Codex reader and Connect store are used, never Keychain.
const roots: string[] = [];
const controllers: ReturnType<typeof createLiveTuiController>[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.stop();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});
function machine(saved: "codex" | "claude-code" | "gemini" | "copilot", fetch?: typeof globalThis.fetch) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tui2-login-")); roots.push(root);
  const home = path.join(root, "home"); const omegaHome = path.join(root, "omega"); const workspaceRoot = path.join(root, "ws");
  for (const dir of [home, omegaHome, workspaceRoot]) mkdirSync(dir, { recursive: true });
  if (saved === "codex") {
    mkdirSync(path.join(home, ".codex"));
    writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-codex-fixture-value" }));
  } else if (saved === "claude-code") {
    mkdirSync(path.join(home, ".claude"));
    writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-claude-access" } }));
  } else if (saved === "gemini") {
    mkdirSync(path.join(home, ".gemini"));
    writeFileSync(path.join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ fixture: true }));
  } else {
    mkdirSync(path.join(home, ".config", "github-copilot"), { recursive: true });
    writeFileSync(path.join(home, ".config", "github-copilot", "apps.json"), JSON.stringify({
      "github.com:Iv1.b507a08c87ecfe98": { oauth_token: "synthetic-copilot-fixture-value" }
    }));
  }
  vi.stubEnv("HOME", home); vi.stubEnv("CODEX_HOME", path.join(home, ".codex")); vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
  const controller = createLiveTuiController({ args: ["--model", "echo"], workspaceRoot,
    io: { env: { HOME: home, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(root, "brain") }, ...(fetch !== undefined ? { fetch } : {}) } });
  controllers.push(controller); return { controller, omegaHome };
}
function storedVendors(home: string): string[] {
  const file = path.join(home, "connect.json");
  return existsSync(file) ? Object.keys((JSON.parse(readFileSync(file, "utf8")) as { credentials?: Record<string, unknown> }).credentials ?? {}) : [];
}

describe("real controller: import guidance and allowed reuse", () => {
  it("Codex scan names the menu reuse route", async () => {
    const { controller } = machine("codex");
    const text = (await controller.importLocalAgents!(undefined)).text;
    const line = text.split("\n").find((row) => row.includes("Codex"));
    expect(line).toContain("login available (reuse via /login)");
    expect(text).toContain("ChatGPT (Codex) / Anthropic Claude Code / GitHub Copilot (editor) login is reused via /login");
  });
  it("Gemini scan stays explicit that its Google login is not imported", async () => {
    const { controller } = machine("gemini");
    const text = (await controller.importLocalAgents!(undefined)).text;
    expect(text).toContain("its Google login is not imported");
    expect(text).toContain("set GEMINI_API_KEY");
    expect(text).not.toMatch(/reuse via \/login|\/login reuses/);
  });
  it("the menu's reusable list is wired to the Codex and Claude Code readers", async () => {
    const { controller, omegaHome } = machine("claude-code");
    expect(AUTH_MENU_REUSABLE_LOGINS).toEqual(["codex", "claude-code", "github-copilot"]);
    expect(await controller.loginReuse!(AUTH_MENU_REUSABLE_LOGINS)).toMatchObject({ ok: true, vendor: "anthropic" });
    expect(storedVendors(omegaHome)).toContain("anthropic");
  });
  it("the menu's reusable list reads and stores the selected saved login", async () => {
    const { controller, omegaHome } = machine("codex");
    const read = vi.spyOn(foreignReaders, "readCodexCredential");
    expect(AUTH_MENU_REUSABLE_LOGINS).toEqual(["codex", "claude-code", "github-copilot"]);
    expect((await controller.loginReuse!(AUTH_MENU_REUSABLE_LOGINS)).ok).toBe(true);
    expect(read).toHaveBeenCalledOnce(); expect(storedVendors(omegaHome)).toContain("openai");
  });
  it("the Copilot reuse row reports a miss without writing when no editor login exists", async () => {
    const { controller, omegaHome } = machine("codex");
    const read = vi.spyOn(foreignReaders, "readCopilotAppsCredential");
    expect((await controller.loginReuse!(["github-copilot"])).ok).toBe(false);
    expect(read).toHaveBeenCalledOnce(); expect(storedVendors(omegaHome)).toEqual([]);
    expect(existsSync(path.join(omegaHome, "connect.json"))).toBe(false);
  });
  it("control: unrestricted reuse reads and stores that same synthetic Codex login", async () => {
    const { controller, omegaHome } = machine("codex");
    const read = vi.spyOn(foreignReaders, "readCodexCredential");
    expect(await controller.loginReuse!()).toMatchObject({ ok: true, vendor: "openai" });
    expect(read).toHaveBeenCalledOnce(); expect(storedVendors(omegaHome)).toContain("openai");
  });
});

describe("GitHub Copilot editor login reuse", () => {
  it("reads and stores a Copilot editor login from the TUI reuse action", async () => {
    const { controller, omegaHome } = machine("copilot");
    const read = vi.spyOn(foreignReaders, "readCopilotAppsCredential");
    expect(await controller.loginReuse!(["github-copilot"])).toMatchObject({ ok: true, vendor: "github-copilot" });
    expect(read).toHaveBeenCalledOnce();
    expect(storedVendors(omegaHome)).toContain("github-copilot");
  });
  it("brings the models that GitHub lists for that account and a chat can use", async () => {
    const list = [{ id: "claude-sonnet-5.6" }, { id: "gpt-6.3-astra", supported_endpoints: ["/responses"] }];
    const { controller } = machine("copilot", async (input) =>
      Response.json(String(input).endsWith("/models") ? { data: list } : { token: "copilot-token", expires_at: 4_000_000_000 }));
    expect(await controller.loginReuse!(["github-copilot"])).toEqual({ ok: true, vendor: "github-copilot", models: ["claude-sonnet-5.6"] });
  });
  it("a chat that was signed in before asks for them when /model opens, and shows them there", async () => {
    let list = ["claude-sonnet-5.6"];
    const asked: string[] = [];
    const { controller } = machine("copilot", async (input) => {
      asked.push(new URL(String(input)).host);
      return Response.json(String(input).endsWith("/models") ? { data: list.map((id) => ({ id })) } : { token: "copilot-token", expires_at: 4_000_000_000 });
    });
    const rows = () => modelRowsForVendor("github-copilot", "claude-sonnet-5.6", undefined, undefined, "oauth").map(({ id }) => id);
    controller.refreshModelOptions!();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(asked.filter((host) => host.includes("github"))).toEqual([]); // nobody has signed in
    await controller.loginReuse!(["github-copilot"]);
    expect(asked).toContain("api.githubcopilot.com");
    list = ["gemini-4-hydrogen", "claude-sonnet-5.6", "claude-haiku-4.5"];
    controller.refreshModelOptions!();
    await vi.waitFor(() => expect(rows()).toEqual([...list, CUSTOM_MODEL_ENTRY]), { timeout: 5_000 });
    // Not for a company that is not connected.
    expect(modelRowsForVendor("github-copilot", "claude-sonnet-5.6", undefined, undefined, "oauth", undefined, false).map(({ id }) => id)).not.toContain("gemini-4-hydrogen");
  });
});
