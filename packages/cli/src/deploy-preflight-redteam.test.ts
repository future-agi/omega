import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCanaryStagesBps, runDeployPreflight } from "./deploy-preflight.js";

const tempDirs: string[] = [];

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-deploy-rt-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("deploy-preflight red-team regressions (F-401, F-409)", () => {
  it("F-401: catches unquoted .env, plain --env secrets, JSON keys (upper & camelCase), Stripe/AWS/JWT/GitLab/HF/PEM, and >512KiB files", () => {
    const stripeLive = ["sk", "live", "51ABCDefgh0123456789xyz"].join("_");
    const stripeRestricted = ["rk", "live", "51ABCDefgh0123456789xyz"].join("_");
    const stripeWhsec = ["whsec", "0123456789abcdef0123456789"].join("_");
    const awsSts = "ASIA" + "IOSFODNN7EXAMPLE";
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    ].join(".");
    const gitlabTok = "glpat-" + "AbCdEfGhIjKlMnOpQrSt";
    const hfTok = "hf_" + "AbCdEfGhIjKlMnOpQrStUvWxYz";
    const openaiKey = ["sk", "proj", "0123456789abcdefABCDEF0123456789"].join("-");

    const cases: Array<{ readonly name: string; readonly files: Record<string, string>; readonly env?: Record<string, string> }> = [
      {
        name: "unquoted .env DB_PASSWORD / JWT_SECRET / AWS_SECRET_ACCESS_KEY",
        files: {
          "omega.studio.json": "{}",
          ".env": [
            ["DB_PASSWORD", "super_secret_db_pass_99"].join("="),
            ["JWT_SECRET", ["my", "jwt", "signing", "secret", "12345"].join("_")].join("="),
            ["AWS_SECRET_ACCESS_KEY", ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/")].join("=")
          ].join("\n") + "\n"
        }
      },
      {
        name: "plain --env secret without provider prefix",
        files: { "omega.studio.json": "{}" },
        env: { DB_PASSWORD: "plain_env_secret_value_123" }
      },
      {
        name: "JSON uppercase API_KEY",
        files: { "omega.studio.json": "{}", "config/secrets.json": JSON.stringify({ API_KEY: "hardcoded_json_secret_987654" }) }
      },
      {
        name: "JSON camelCase apiKey & dbPassword",
        files: { "omega.studio.json": "{}", "config/app.json": JSON.stringify({ nested: { apiKey: ["camel", "secret", "val", "123456"].join("_"), dbPassword: ["camel", "db", "password", "99"].join("_") } }) }
      },
      {
        name: "Stripe sk_live_",
        files: { "omega.studio.json": "{}", "pay.ts": `export const k = "${stripeLive}";\n` }
      },
      {
        name: "Stripe rk_live_",
        files: { "omega.studio.json": "{}", "pay.ts": `export const k = "${stripeRestricted}";\n` }
      },
      {
        name: "Stripe whsec_",
        files: { "omega.studio.json": "{}", "hook.ts": `export const k = "${stripeWhsec}";\n` }
      },
      {
        name: "AWS STS ASIA key",
        files: { "omega.studio.json": "{}", "aws.ts": `export const id = "${awsSts}";\n` }
      },
      {
        name: "Bearer JWT",
        files: { "omega.studio.json": "{}", "auth.ts": `export const hdr = "Bearer ${fakeJwt}";\n` }
      },
      {
        name: "Standalone JWT",
        files: { "omega.studio.json": "{}", "token.txt": `${fakeJwt}\n` }
      },
      {
        name: "GitLab glpat-",
        files: { "omega.studio.json": "{}", "ci.ts": `export const tok = "${gitlabTok}";\n` }
      },
      {
        name: "HuggingFace hf_",
        files: { "omega.studio.json": "{}", "ml.ts": `export const tok = "${hfTok}";\n` }
      },
      {
        name: "PEM private key",
        files: { "omega.studio.json": "{}", "key.pem": "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n" }
      },
      {
        name: "File > 512 KiB with secret spanning chunk boundary",
        files: {
          "omega.studio.json": "{}",
          "big.log": `${"a".repeat(520 * 1024)}\nleaked=${openaiKey}\n`
        }
      }
    ];

    for (const c of cases) {
      const dir = makeTempProject(c.files);
      const report = runDeployPreflight({
        projectDir: dir,
        mode: "dry-run",
        ...(c.env ? { env: c.env } : {})
      });
      expect(report.secretScan.passed, `Expected secret scan to BLOCK: ${c.name}`).toBe(false);
      expect(report.ok, `Expected preflight ok=false: ${c.name}`).toBe(false);
      expect(report.secretScan.findings.length, `Expected findings > 0: ${c.name}`).toBeGreaterThan(0);
    }
  });

  it("F-409: parseCanaryStagesBps rejects empty segments like ',10,100', '10,,100', '10,100,'", () => {
    expect(() => parseCanaryStagesBps(",10,100")).toThrow();
    expect(() => parseCanaryStagesBps("10,,100")).toThrow();
    expect(() => parseCanaryStagesBps("10,100,")).toThrow();
    expect(() => parseCanaryStagesBps("   ")).toThrow();
    expect(parseCanaryStagesBps("10,50,100")).toEqual([0, 1000, 5000, 10000]);
  });
});
