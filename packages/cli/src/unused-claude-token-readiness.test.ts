// Stored Anthropic Claude Pro/Max OAuth credentials are active, usable credentials across
// setup, onboarding detection, chat readiness, and provider projection.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { detectProviders } from "./chat/onboarding-wizard.js";
import { inspectSetupStoredCredentials } from "./chat/setup-credentials.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore, hasUsableStoredCredential } from "./connect/store.js";
import { setupCommand } from "./setup-command.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;

describe("a stored Anthropic OAuth credential is counted as a ready credential across surfaces", () => {
  let home: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-anthropic-oauth-ready-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-anthropic-oauth-ws-"));
    env = { OMEGA_HOME: home, OMEGA_PROVIDERS_FILE: path.join(home, "providers.json") } as NodeJS.ProcessEnv;
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-ACTIVE", "anthropic-oauth"),
      source: "login"
    });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  function setup(args: readonly string[], runEnv: NodeJS.ProcessEnv = env): Promise<{ code: number; text: string }> {
    const out: string[] = [];
    return setupCommand(args, {
      stdout: { write: (value: string) => (out.push(value), true) },
      env: runEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    }).then((code) => ({ code, text: out.join("") }));
  }

  it("omega setup reports anthropic ready", async () => {
    const { text } = await setup([]);
    expect(text).toMatch(/ready (?:for|to chat with): anthropic/u);
  });

  it("omega setup --json lists anthropic as a ready backend", async () => {
    const { text } = await setup(["--json"]);
    const receipt = (JSON.parse(text) as { setupOnboarding: { credentials: { status: string; readyBackends: Array<{ backend: string }> } } }).setupOnboarding;
    expect(receipt.credentials.status).toBe("ready");
    expect(receipt.credentials.readyBackends.some((b) => b.backend === "anthropic")).toBe(true);
  });

  it("omega setup --answers --check finds the stored anthropic credential", async () => {
    const { text } = await setup(["--answers", JSON.stringify({ backend: "anthropic", model: "claude-sonnet-4-6" }), "--dry-run", "--check"]);
    expect(text).toContain("anthropic stored credential present");
  });

  it("the model picker and first-run wizard show Anthropic as configured", () => {
    expect(detectProviders(env).find((p) => p.vendor === "anthropic")).toMatchObject({ configured: true, via: "connect", authMode: "oauth" });
  });

  it("the full-screen chat counts it as a usable stored credential", async () => {
    expect(hasUsableStoredCredential(await new OmegaConnectStore({ dir: home }).load())).toBe(true);
  });

  it("the chat's /setup checks count it as a stored credential", async () => {
    expect((await inspectSetupStoredCredentials(env)).vendors).toContain("anthropic");
  });

  it("the offline echo notice points to omega chat --backend anthropic", async () => {
    const resolved = await resolveChatBackend({ env }, []);
    if (!resolved.ok) throw new Error(resolved.message);
    const content = String((await resolved.provider.generate(request)).content);
    expect(content).toContain("omega chat --backend anthropic");
  });
});
