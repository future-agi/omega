import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as foreignReaders from "../../connect/foreign-readers.js";
import { createLiveTuiController } from "./live-controller.js";
import { AUTH_MENU_REUSABLE_LOGINS } from "./auth-menu-offers.js";

// Synthetic isolated homes only. The real Codex reader and Connect store are used, never Keychain.
const roots: string[] = [];
const controllers: ReturnType<typeof createLiveTuiController>[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.stop();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});
function machine(saved: "codex" | "gemini") {
  const root = mkdtempSync(path.join(os.tmpdir(), "tui2-login-")); roots.push(root);
  const home = path.join(root, "home"); const omegaHome = path.join(root, "omega"); const workspaceRoot = path.join(root, "ws");
  for (const dir of [home, omegaHome, workspaceRoot]) mkdirSync(dir, { recursive: true });
  if (saved === "codex") {
    mkdirSync(path.join(home, ".codex"));
    writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-codex-fixture-value" }));
  } else {
    mkdirSync(path.join(home, ".gemini"));
    writeFileSync(path.join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ fixture: true }));
  }
  vi.stubEnv("HOME", home); vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
  const controller = createLiveTuiController({ args: ["--model", "echo"], workspaceRoot,
    io: { env: { HOME: home, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(root, "brain") } } });
  controllers.push(controller); return { controller, omegaHome };
}
function storedVendors(home: string): string[] {
  const file = path.join(home, "connect.json");
  return existsSync(file) ? Object.keys((JSON.parse(readFileSync(file, "utf8")) as { credentials?: Record<string, unknown> }).credentials ?? {}) : [];
}

describe("real controller: import guidance and allowed reuse", () => {
  it("Codex scan names the unchanged shell route, not a nonexistent menu row", async () => {
    const { controller } = machine("codex");
    const text = (await controller.importLocalAgents!(undefined)).text;
    const line = text.split("\n").find((row) => row.includes("Codex"));
    expect(line).toContain("/login does not reuse it");
    expect(line).toContain("omega auth login --openai --reuse imports it");
    expect(text).toContain("Pick a model via /model.");
    expect(text).not.toMatch(/reuse via \/login|Reuse existing login/);
  });
  it("Gemini scan stays explicit that its Google login is not imported", async () => {
    const { controller } = machine("gemini");
    const text = (await controller.importLocalAgents!(undefined)).text;
    expect(text).toContain("its Google login is not imported");
    expect(text).toContain("set GEMINI_API_KEY");
    expect(text).not.toMatch(/reuse via \/login|\/login reuses/);
  });
  it("the menu's empty list performs no Codex read and no store write", async () => {
    const { controller, omegaHome } = machine("codex");
    const read = vi.spyOn(foreignReaders, "readCodexCredential");
    expect(AUTH_MENU_REUSABLE_LOGINS).toEqual([]);
    expect((await controller.loginReuse!(AUTH_MENU_REUSABLE_LOGINS)).ok).toBe(false);
    expect(read).not.toHaveBeenCalled(); expect(storedVendors(omegaHome)).toEqual([]);
    expect(existsSync(path.join(omegaHome, "connect.json"))).toBe(false);
  });
  it("control: unrestricted reuse reads and stores that same synthetic Codex login", async () => {
    const { controller, omegaHome } = machine("codex");
    const read = vi.spyOn(foreignReaders, "readCodexCredential");
    expect(await controller.loginReuse!()).toMatchObject({ ok: true, vendor: "openai" });
    expect(read).toHaveBeenCalledOnce(); expect(storedVendors(omegaHome)).toContain("openai");
  });
});
