import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runDeployPreflight } from "./deploy-preflight.js";

/** The rules the dry run names for one project file holding `text`. */
function found(text: string, file = "agent.py"): string[] {
  const projectDir = mkdtempSync(path.join(tmpdir(), "omega-preflight-placeholders-"));
  try {
    writeFileSync(path.join(projectDir, file), text);
    const report = runDeployPreflight({
      projectDir,
      deploymentName: "a",
      env: {},
      secretRefs: [],
      mode: "dry-run",
    });
    return report.secretScan.findings.map((finding) => finding.ruleId);
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
}
// In pieces, so that no made-up value stands in this file as one word.
const VALUE = ["made", "up", "value", "1"].join("-");
const PASSWORD = ["pass", "word"].join("");
const KEY = "OPENAI_API_KEY";

interface SharedCase {
  readonly id: string;
  readonly files: readonly {
    readonly path: string;
    readonly text?: string;
    readonly parts?: readonly string[];
  }[];
}
const shared = JSON.parse(
  readFileSync(
    new URL("../../../sdks/python/omega_client/tests/bundle-vector-cases.json", import.meta.url),
    "utf8",
  ),
) as { cases: readonly SharedCase[] };
const uris = shared.cases.filter((item) => item.id.startsWith("content-uri-"));

describe("the dry run and values that are filled in later", () => {
  it("judges a connection URI as the bundle does", () => {
    expect(uris.length).toBeGreaterThan(30);
    for (const item of uris) {
      const text = item.files.map((file) => file.parts?.join("") ?? file.text!).join("\n");
      expect([item.id, found(text)]).toEqual([
        item.id,
        item.id.endsWith("-kept") ? [] : ["basic_auth_connection_uri"],
      ]);
    }
  });

  it.each([
    `${KEY} = os.environ["${KEY}"]`,
    `${KEY} = os.environ.get("${KEY}", "")  # set by the deploy`,
    `${KEY} = os.getenv('${KEY}')`,
    `${KEY}: process.env.${KEY},`,
    `${KEY} = process.env.${KEY}! ?? "";`,
    `${KEY}={${KEY}_VALUE}`,
    `${KEY}=your-api-key-here`,
    `${PASSWORD}="{db_${PASSWORD}}"`,
    `${PASSWORD} = '%(db_${PASSWORD})s'`,
    `api_key: "os.environ/${KEY}"`,
  ])("takes %s", (text) => {
    expect(found(`${text}\n`)).toEqual([]);
  });

  it("takes a placeholder in a JSON file", () => {
    for (const value of ["{db_pw}", "%(db_pw)s", `os.environ/${KEY}`]) {
      expect(found(JSON.stringify({ [PASSWORD]: value }), "settings.json")).toEqual([]);
    }
  });

  it("reads a very long run of spaces in no time", () => {
    const start = performance.now();
    expect(found(`${KEY} = os.environ["A"]${" ".repeat(50_000)}x\\n`)).toEqual([
      "unquoted_secret_assignment",
    ]);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it.each([
    [`${KEY} = os.getenv("${KEY}", "${VALUE}")`, "unquoted_secret_assignment"],
    [`${KEY} = os.getenv("${KEY}") or "${VALUE}"`, "unquoted_secret_assignment"],
    [`${KEY}={name}${VALUE}`, "unquoted_secret_assignment"],
    [`${KEY}=${VALUE}`, "unquoted_secret_assignment"],
    [`${PASSWORD}="{name}${VALUE}"`, "hardcoded_secret_assignment"],
    [`${PASSWORD}="${VALUE}"`, "hardcoded_secret_assignment"],
    [`api_key: "os.environ/${KEY} ${VALUE}"`, "hardcoded_secret_assignment"],
  ])("still names %s", (text, rule) => {
    expect(found(`${text}\n`)).toEqual([rule]);
  });
});
