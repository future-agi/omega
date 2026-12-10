import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canUseStartupFastPath,
  formatFastAuthStatus,
  inspectFastAuthStatus,
  isFastAuthStatusInvocation,
  isFastHelpInvocation,
  maskSecretPreview,
  redactFastPathText,
  renderFastTopLevelHelp,
  tryRunStartupFastPath
} from "./startup-fast-path.js";

describe("startup-fast-path (zero-@omega/core helpers)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("imports zero @omega/core or cli-main modules", () => {
    const src = readFileSync(new URL("./startup-fast-path.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']@omega\//);
    expect(src).not.toMatch(/from\s+["']\.\/cli-main/);
  });

  it("classifies --help, -h, help, empty argv, and auth status cleanly", () => {
    expect(isFastHelpInvocation([])).toBe(true);
    expect(isFastHelpInvocation(["--help"])).toBe(true);
    expect(isFastHelpInvocation(["-h"])).toBe(true);
    expect(isFastHelpInvocation(["help"])).toBe(true);
    expect(isFastHelpInvocation(["help", "--all"])).toBe(false);
    expect(isFastHelpInvocation(["chat", "--help"])).toBe(false);

    expect(isFastAuthStatusInvocation(["auth", "status"])).toBe(true);
    expect(isFastAuthStatusInvocation(["auth", "status", "--json"])).toBe(true);
    expect(isFastAuthStatusInvocation(["auth", "login"])).toBe(false);
    expect(isFastAuthStatusInvocation(["auth", "status", "--unknown"])).toBe(false);
  });

  it("stands down when NODE_OPTIONS, execArgv, or OMEGA_ALLOW_INTRINSIC_MUTATION is active", () => {
    expect(canUseStartupFastPath(["--help"], {}, [])).toBe(true);
    expect(canUseStartupFastPath(["--help"], { NODE_OPTIONS: "--inspect" }, [])).toBe(false);
    expect(canUseStartupFastPath(["--help"], {}, ["--import", "foo"])).toBe(false);
    expect(canUseStartupFastPath(["--help"], { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }, [])).toBe(false);
    expect(canUseStartupFastPath(["--help"], { OMEGA_ALLOW_INTRINSIC_MUTATION: "0" }, [])).toBe(true);
  });

  it("renders --help fast path with core onboarding commands", () => {
    let out = "";
    const result = tryRunStartupFastPath(
      ["--help"],
      {
        stdout: { write(chunk) { out += chunk; return true; } },
        stderr: { write() { return true; } },
        env: {}
      },
      { harden: false, execArgv: [] }
    );
    expect(result).toEqual({ handled: true, exitCode: 0 });
    expect(out).toBe(renderFastTopLevelHelp());
    expect(out).toContain("omega — terminal-first agent framework");
    expect(out).toContain("omega chat");
    expect(out).toContain("omega auth status");
  });

  it("reports auth status from connect.json and env without leaking raw secrets", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-"));
    dirs.push(dir);
    const rawSecret = ["sk", "fixture", "alpha", "0000000000000000"].join("-");
    const envSecret = ["sk", "fixture", "beta", "9999999999999999"].join("-");
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        tosAcknowledged: true,
        credentials: {
          openai: { authMode: "apiKey", apiKey: rawSecret }
        }
      }),
      "utf8"
    );

    const env = { OMEGA_HOME: dir, ANTHROPIC_API_KEY: envSecret };
    const report = inspectFastAuthStatus(env);
    expect(report.tosAcknowledged).toBe(true);
    const openai = report.vendors.find((v) => v.vendor === "openai");
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(openai?.configured).toBe(true);
    expect(openai?.source).toBe("store");
    expect(openai?.preview).toBe(maskSecretPreview(rawSecret));
    expect(anthropic?.configured).toBe(true);
    expect(anthropic?.source).toBe("env");

    const text = formatFastAuthStatus(report);
    expect(text).toContain("openai: apiKey (stored)");
    expect(text).toContain("anthropic: apiKey (env ANTHROPIC_API_KEY)");
    expect(text).not.toContain(rawSecret);
    expect(text).not.toContain(envSecret);

    let jsonOut = "";
    const jsonRes = tryRunStartupFastPath(
      ["auth", "status", "--json"],
      {
        stdout: { write(chunk) { jsonOut += chunk; return true; } },
        stderr: { write() { return true; } },
        env
      },
      { harden: false, execArgv: [] }
    );
    expect(jsonRes).toEqual({ handled: true, exitCode: 0 });
    expect(jsonOut).not.toContain(rawSecret);
    const parsed = JSON.parse(jsonOut) as { tosAcknowledged: boolean };
    expect(parsed.tosAcknowledged).toBe(true);
  });

  it("reads OmegaConnectStore secret/source credentials without leaking raw secrets", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-secret-"));
    dirs.push(dir);
    const rawSecret = "placeholder-anthropic-key";
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: false,
        credentials: {
          anthropic: { vendor: "anthropic", authMode: "apiKey", secret: rawSecret, source: "manual" }
        }
      }),
      "utf8"
    );

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(anthropic?.configured).toBe(true);
    expect(anthropic?.source).toBe("store");
    expect(anthropic?.credentialSource).toBe("manual");
    expect(anthropic?.preview).toBe("secret(anthropic-apiKey:…-key)");

    const text = formatFastAuthStatus(report);
    expect(text).toContain("anthropic: apiKey (manual) secret(anthropic-apiKey:…-key)");
    expect(text).not.toContain(rawSecret);
  });

  it("reports both OmegaConnectStore secret credentials and AGENTCC_API_KEY one-key gateway without leaking secrets", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-combined-"));
    dirs.push(dir);
    const rawSecret = "placeholder-openai-key";
    const rawGatewayKey = ["sk", "agentcc", "fast", "fixture", "12345678"].join("-");
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: {
          openai: { vendor: "openai", authMode: "apiKey", secret: rawSecret, source: "manual" }
        }
      }),
      "utf8"
    );

    const report = inspectFastAuthStatus({
      OMEGA_HOME: dir,
      AGENTCC_API_KEY: rawGatewayKey,
      OMEGA_GATEWAY_URL: "http://127.0.0.1:18090"
    });
    expect(report.oneKeyGateway).toEqual({
      configured: true,
      envVar: "AGENTCC_API_KEY",
      baseUrl: "http://127.0.0.1:18090/v1"
    });
    const openai = report.vendors.find((v) => v.vendor === "openai");
    expect(openai?.configured).toBe(true);
    expect(openai?.credentialSource).toBe("manual");

    const text = formatFastAuthStatus(report);
    expect(text).toContain("future-agi gateway: apiKey (env AGENTCC_API_KEY -> http://127.0.0.1:18090/v1) — one-key routing active");
    expect(text).toContain("openai: apiKey (manual) secret(openai-apiKey:…-key)");
    expect(text).not.toContain(rawSecret);
    expect(text).not.toContain(rawGatewayKey);
  });

  it("redacts credential-shaped spans from text", () => {
    const sample = ["sk", "abc12345678901234567890"].join("-");
    expect(redactFastPathText(`failed with ${sample}`)).toBe("failed with [redacted]");
  });

  it("BUG-002 & BUG-018: honors ANTHROPIC_AUTH_TOKEN and surfaces configured vendors above the unconfigured summary", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-token-"));
    dirs.push(dir);
    const token = ["proxy", "ant", "token", "987654"].join("-");
    const report = inspectFastAuthStatus({ OMEGA_HOME: dir, ANTHROPIC_AUTH_TOKEN: token });
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(anthropic?.configured).toBe(true);
    expect(anthropic?.source).toBe("env");
    expect(anthropic?.envVar).toBe("ANTHROPIC_AUTH_TOKEN");
    const text = formatFastAuthStatus(report);
    expect(text).toContain("anthropic: apiKey (env ANTHROPIC_AUTH_TOKEN)");
    expect(text).toContain("not configured (");
    expect(text.indexOf("anthropic:")).toBeLessThan(text.indexOf("not configured ("));
    expect(text).not.toContain(token);
  });

  it("BUG-013: surfaces corrupt connect.json with a loud error and non-zero exit code", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-corrupt-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "connect.json"), "{ not valid json", "utf8");
    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    expect(report.storeError).toBeTruthy();
    const text = formatFastAuthStatus(report);
    expect(text).toContain("WARNING: unreadable credential store");
    expect(text).toContain("repair or remove");
    let out = "";
    const res = tryRunStartupFastPath(
      ["auth", "status"],
      {
        stdout: { write(chunk) { out += chunk; return true; } },
        stderr: { write() { return true; } },
        env: { OMEGA_HOME: dir }
      },
      { harden: false, execArgv: [] }
    );
    expect(res).toEqual({ handled: true, exitCode: 1 });
    expect(out).toContain("WARNING: unreadable credential store");
  });
});
