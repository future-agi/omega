// F-L04-03, decision D1: a Claude subscription token an earlier Omega version stored stays in
// connect.json, in quarantine, until the user removes it, but Omega never sends it. So no surface may count it
// as a ready Anthropic credential: `omega setup` said "Credentials ready for: anthropic (oauth, stored)"
// and sent the user to `omega chat --backend anthropic`, which refused the token and said "run omega
// setup". One case per surface; an API key from the environment still counts (the last case).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { detectProviders } from "./chat/onboarding-wizard.js";
import { inspectSetupStoredCredentials } from "./chat/setup-credentials.js";
import { UNUSED_CLAUDE_TOKEN_REASON } from "./connect/backend.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore, hasUsableStoredCredential } from "./connect/store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { setupCommand } from "./setup-command.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;

describe("a stored Claude subscription token is never counted as a ready credential", () => {
  let home: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-unused-claude-token-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-unused-claude-token-ws-"));
    env = { OMEGA_HOME: home, OMEGA_PROVIDERS_FILE: path.join(home, "providers.json") } as NodeJS.ProcessEnv;
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-LEGACY", "anthropic-oauth"),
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

  it("omega setup does not report it ready and says why it is not used", async () => {
    const { text } = await setup([]);
    expect(text).not.toMatch(/ready (?:for|to chat with): anthropic/u);
    expect(text).toContain(UNUSED_CLAUDE_TOKEN_REASON);
  });

  it("omega setup --json lists no ready backend", async () => {
    const { text } = await setup(["--json"]);
    const receipt = (JSON.parse(text) as { setupOnboarding: { credentials: { status: string; readyBackends: unknown[] } } }).setupOnboarding;
    expect(receipt.credentials).toMatchObject({ status: "missing", readyBackends: [] });
  });

  it("omega setup --answers --check finds no stored anthropic credential", async () => {
    const { text } = await setup(["--answers", JSON.stringify({ backend: "anthropic", model: "claude-sonnet-4-6" }), "--dry-run", "--check"]);
    expect(text).not.toContain("anthropic stored credential present");
    expect(text).toContain("no stored anthropic credential found");
  });

  it("the model picker and the first-run wizard show Anthropic as not configured", () => {
    expect(detectProviders(env).find((p) => p.vendor === "anthropic")).toMatchObject({ configured: false, via: "none" });
  });

  it("the full-screen chat does not skip its first-run wizard for it", async () => {
    expect(hasUsableStoredCredential(await new OmegaConnectStore({ dir: home }).load())).toBe(false);
  });

  it("the chat's /setup checks do not count it as a stored credential", async () => {
    expect((await inspectSetupStoredCredentials(env)).vendors).not.toContain("anthropic");
  });

  it("the offline echo notice does not tell the user to chat with it", async () => {
    const resolved = await resolveChatBackend({ env }, []);
    if (!resolved.ok) throw new Error(resolved.message);
    const content = String((await resolved.provider.generate(request)).content);
    expect(content).not.toContain("omega chat --backend anthropic");
  });

  it("omega providers lists no Anthropic account for it", async () => {
    const view = await new OmegaProviderStore({ dir: home, env }).list();
    expect(view.accounts.map((account) => account.id)).not.toContain("acct_anthropic_legacy");
  });

  it("an Anthropic API key from the environment still counts beside it", async () => {
    const withKey = { ...env, ANTHROPIC_API_KEY: "sk-ant-api03-ENV" } as NodeJS.ProcessEnv;
    expect((await setup([], withKey)).text).toContain("anthropic (apiKey via ANTHROPIC_API_KEY)");
    expect(detectProviders(withKey).find((p) => p.vendor === "anthropic")).toMatchObject({ configured: true, via: "env", authMode: "apiKey" });
  });
});
