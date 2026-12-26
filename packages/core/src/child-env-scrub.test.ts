import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProviderCredentialEnvName, stripProviderCredentialEnv } from "./child-env-scrub.js";
import { buildScrubbedEnv } from "./harness-os/sandbox/exec.js";
import { LocalSandbox } from "./sandbox.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllEnvs();
});

function tempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-env-scrub-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("child-env provider credential scrubbing", () => {
  it("classifies Neon gateway variables, models.dev provider keys and server credentials case-insensitively", () => {
    for (const name of [
      "NEON_AI_GATEWAY_TOKEN",
      "NEON_AI_GATEWAY_BASE_URL",
      "neon_api_key",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "FI_API_KEY",
      "FI_SECRET_KEY",
      "OMEGA_SERVE_TOKEN",
      "OMEGA_SWARM_TOKEN",
      "OMEGA_SERVE_PLATFORM_TOKEN_DIGEST",
      "OMEGA_MANAGED_BEARER"
    ]) {
      expect(isProviderCredentialEnvName(name), name).toBe(true);
    }
    for (const benign of ["PATH", "HOME", "NODE_ENV", "TZ", "APP_GREETING", "OMEGA_FORGE_TEST_SECRET"]) {
      expect(isProviderCredentialEnvName(benign), benign).toBe(false);
    }
  });

  it("stripProviderCredentialEnv returns a clean null-prototype copy without mutating the source", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      APP_MODE: "serve",
      NEON_AI_GATEWAY_TOKEN: "neon-secret-fixture",
      NEON_AI_GATEWAY_BASE_URL: "https://gateway.example.invalid",
      OPENAI_API_KEY: "openai-secret-fixture",
      ANTHROPIC_API_KEY: "anthropic-secret-fixture",
      OMEGA_SERVE_TOKEN: "serve-token-fixture"
    };
    const scrubbed = stripProviderCredentialEnv(source);
    expect(Object.getPrototypeOf(scrubbed)).toBeNull();
    expect(scrubbed.PATH).toBe("/usr/bin");
    expect(scrubbed.APP_MODE).toBe("serve");
    expect(scrubbed.NEON_AI_GATEWAY_TOKEN).toBeUndefined();
    expect(scrubbed.NEON_AI_GATEWAY_BASE_URL).toBeUndefined();
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
    expect(scrubbed.OMEGA_SERVE_TOKEN).toBeUndefined();
    expect(source.NEON_AI_GATEWAY_TOKEN).toBe("neon-secret-fixture");
  });

  it("LocalSandbox never leaks NEON_* or provider keys to spawned children, even when inheritEnv is true", async () => {
    vi.stubEnv("NEON_AI_GATEWAY_TOKEN", "neon-gw-fixture-only");
    vi.stubEnv("NEON_AI_GATEWAY_BASE_URL", "https://neon-gw.example.invalid");
    vi.stubEnv("OPENAI_API_KEY", "openai-fixture-only");
    vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-fixture-only");
    vi.stubEnv("OMEGA_SERVE_TOKEN", "serve-fixture-only");
    vi.stubEnv("BENIGN_CHILD_FLAG", "visible-when-inheriting");

    const root = tempRoot();
    const script = "console.log(JSON.stringify({ neonTok: process.env.NEON_AI_GATEWAY_TOKEN ?? null, neonUrl: process.env.NEON_AI_GATEWAY_BASE_URL ?? null, openai: process.env.OPENAI_API_KEY ?? null, anthropic: process.env.ANTHROPIC_API_KEY ?? null, serve: process.env.OMEGA_SERVE_TOKEN ?? null, benign: process.env.BENIGN_CHILD_FLAG ?? null }))";

    const defaultSandbox = new LocalSandbox({ mode: "local", root });
    const defaultResult = await defaultSandbox.run({ command: process.execPath, args: ["-e", script] });
    expect(defaultResult.exitCode).toBe(0);
    expect(JSON.parse(defaultResult.stdout)).toEqual({
      neonTok: null, neonUrl: null, openai: null, anthropic: null, serve: null, benign: null
    });

    const inheritingSandbox = new LocalSandbox({ mode: "local", root, inheritEnv: true });
    const inheritingResult = await inheritingSandbox.run({ command: process.execPath, args: ["-e", script] });
    expect(inheritingResult.exitCode).toBe(0);
    expect(JSON.parse(inheritingResult.stdout)).toEqual({
      neonTok: null, neonUrl: null, openai: null, anthropic: null, serve: null, benign: "visible-when-inheriting"
    });

    const explicitOptIn = new LocalSandbox({ mode: "local", root, inheritEnv: false, secretEnv: ["OPENAI_API_KEY"] });
    const optInResult = await explicitOptIn.run({ command: process.execPath, args: ["-e", script] });
    expect(optInResult.exitCode).toBe(0);
    expect(JSON.parse(optInResult.stdout)).toEqual({
      neonTok: null, neonUrl: null, openai: "openai-fixture-only", anthropic: null, serve: null, benign: null
    });
  }, 30_000);

  it("buildScrubbedEnv never forwards NEON_* or provider keys unless explicitly allowlisted", () => {
    vi.stubEnv("NEON_AI_GATEWAY_TOKEN", "neon-gw-fixture-only");
    vi.stubEnv("OPENAI_API_KEY", "openai-fixture-only");
    const env = buildScrubbedEnv(undefined, undefined);
    expect(env.NEON_AI_GATEWAY_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });
});
