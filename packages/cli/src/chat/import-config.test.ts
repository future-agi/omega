import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { detectImportSources, readEnvKeyNames, credentialLikeKeys, describeImportSource, readEnv, mapProviderCredentials } from "./import-config.js";

describe("readEnvKeyNames / credentialLikeKeys", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-import-env-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("returns KEY names only — never values; skips comments/blanks; handles `export`", () => {
    const f = path.join(dir, ".env");
    writeFileSync(f, "# comment\n\nANTHROPIC_API_KEY=sk-supersecret\nexport OPENAI_API_KEY=sk-also-secret\nNOTAKEYLINE\nPORT=8080\n");
    const keys = readEnvKeyNames(f);
    expect(keys).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "PORT"]);
    expect(JSON.stringify(keys)).not.toContain("supersecret"); // no values
    expect(JSON.stringify(keys)).not.toContain("also-secret");
  });

  it("missing file → empty", () => {
    expect(readEnvKeyNames(path.join(dir, "nope.env"))).toEqual([]);
  });

  it("credentialLikeKeys keeps secrets, drops plain config", () => {
    expect(credentialLikeKeys(["ANTHROPIC_API_KEY", "GH_TOKEN", "PORT", "BASE_URL", "MY_SECRET"]))
      .toEqual(["ANTHROPIC_API_KEY", "GH_TOKEN", "MY_SECRET"]);
  });

  it("readEnv returns values (quotes stripped) — used only at apply time", () => {
    const f = path.join(dir, ".env");
    writeFileSync(f, 'ANTHROPIC_API_KEY="sk-quoted"\nOPENAI_API_KEY=sk-plain\n# c\n');
    expect(readEnv(f)).toEqual({ ANTHROPIC_API_KEY: "sk-quoted", OPENAI_API_KEY: "sk-plain" });
  });

  it("mapProviderCredentials maps known provider env-vars to vendors, skips empty, dedups by vendor", () => {
    const creds = mapProviderCredentials({ ANTHROPIC_API_KEY: "a", GEMINI_API_KEY: "g", GOOGLE_API_KEY: "g2", OPENAI_API_KEY: "", NOT_A_PROVIDER: "x" });
    // anthropic + google (GEMINI wins over GOOGLE by map order, deduped); OPENAI empty → skipped; unknown ignored
    expect(creds).toEqual([{ vendor: "anthropic", value: "a" }, { vendor: "google", value: "g" }]);
  });
});

describe("detectImportSources", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-import-home-"));
    env = { HOME: home } as NodeJS.ProcessEnv;
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("reads Hermes providers (auth.json), credential env-var NAMES, and the MCP catalog — no secrets", () => {
    const h = path.join(home, ".hermes");
    mkdirSync(path.join(h, "hermes-agent", "optional-mcps", "linear"), { recursive: true });
    mkdirSync(path.join(h, "hermes-agent", "optional-mcps", "n8n"), { recursive: true });
    writeFileSync(path.join(h, "auth.json"), JSON.stringify({ version: 1, providers: [], active_provider: "anthropic", credential_pool: ["anthropic", "copilot"] }));
    writeFileSync(path.join(h, ".env"), "ANTHROPIC_API_KEY=sk-secret-value\nLOG_LEVEL=debug\n");

    const hermes = detectImportSources(env).find((s) => s.tool === "hermes")!;
    expect(hermes.found).toBe(true);
    expect(hermes.providers).toEqual(["anthropic", "copilot"]);
    expect(hermes.activeProvider).toBe("anthropic");
    expect(hermes.credentialEnvKeys).toEqual(["ANTHROPIC_API_KEY"]); // LOG_LEVEL dropped
    expect(hermes.mcpCatalog).toEqual(["linear", "n8n"]);
    // the preview line carries no secret value
    expect(describeImportSource(hermes)).not.toContain("sk-secret-value");
  });

  it("reports openclaw as not-found when ~/.openclaw is absent", () => {
    const oc = detectImportSources(env).find((s) => s.tool === "openclaw")!;
    expect(oc.found).toBe(false);
    expect(oc.providers).toEqual([]);
    expect(describeImportSource(oc)).toContain("not found");
  });

  it("reads OpenClaw providers + extensions from openclaw.json when present", () => {
    const o = path.join(home, ".openclaw");
    mkdirSync(path.join(o, "extensions", "slack"), { recursive: true });
    writeFileSync(path.join(o, "openclaw.json"), JSON.stringify({ providers: { anthropic: {}, openai: {} } }));
    const oc = detectImportSources(env).find((s) => s.tool === "openclaw")!;
    expect(oc.found).toBe(true);
    expect(oc.providers).toEqual(["anthropic", "openai"]);
    expect(oc.mcpCatalog).toEqual(["slack"]);
  });
});
