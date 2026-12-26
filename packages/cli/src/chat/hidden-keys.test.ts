/** How a key is drawn in the message box. Every key here is made up when the test runs. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { keysHidden, withHiddenKeys } from "./hidden-keys.js";
import { everydayLines } from "./typed-keys-everyday.test-helper.js";

const body = (length: number): string => "aB3dE5gH7jK9".repeat(12).slice(0, length);
const STARTS = [
  ...["sk-", "sk-proj-", `sk-ant-${"api03-"}`, `sk-or-${"v1-"}`, "gsk_", "AIza", "xai-", "nvapi-"],
  ...["hf_", "pplx-", "csk-", "ghp_", "github_pat_", "glpat-", "npm_", "tgp_v1_", "ABSK", "eyJ"],
];

/** Runs before anything has loaded the rule of core, as the first screen does. */
describe("the first piece of a key", () => {
  it.each(STARTS)("%s hides from its eighth sign on, and all that comes behind", (start) => {
    for (let length = 8; length <= 60; length += 1) {
      const shown = withHiddenKeys(`use ${start}${body(length)}`);
      expect(shown).toMatch(/^use \S*••••••$/u);
      expect(shown).not.toContain(body(3));
    }
  });

  it("needs no digit behind a beginning that no other word has", () => {
    for (const start of ["sk-proj-", "sk-ant-", "ghp_", "github_pat_", "glpat-", "gsk_", "AIza"])
      expect(withHiddenKeys(`use ${start}ABCDefgh`)).toMatch(/^use \S*••••••$/u);
    for (const word of [
      "sk-ABCDefghIJ",
      "hf_transformers",
      "npm_configuration",
      "sk-proj-old-name",
    ])
      expect(keysHidden(`use ${word}`), word).toBeUndefined();
  });

  const SECRET = `wJalr/${body(24)}+Ab9`;
  it.each([
    [`aws_secret_access_key=${SECRET}`, "aws_secret_access_key=••••••"],
    [`AWS_SECRET_ACCESS_KEY="${SECRET}"`, 'AWS_SECRET_ACCESS_KEY="••••••"'],
    [`{"clientSecret": "${SECRET}"} is it`, '{"clientSecret": "••••••"} is it'],
    [`db_password: ${SECRET}, right?`, "db_password: ••••••, right?"],
    [`export AZURE_API_KEY=${body(32)} && go`, "export AZURE_API_KEY=•••••• && go"],
  ])("hides a long value behind a name that says it is secret: %s", (text, shown) => {
    expect(withHiddenKeys(text)).toBe(shown);
  });

  it("leaves other values behind such a name", () => {
    for (const line of [
      "const apiKey = process.env.OPENAI_API_KEY_2;",
      "api_key: ${{ secrets.DEPLOY_KEY_2025 }}",
      "secret: my-app/prod/db-2024-01",
      "the password: it is on the yellow note",
      "privateKey: ./keys/server-2025.pem",
      "const secret = base64FromString2024(credential);",
      "nextToken=AAAAB3NzaC1yc2EAAAADAQABAAAB2",
      "secret_name = projects/12345/secrets/db/versions/1",
      "accessKeyId and secretAccessKey are both missing",
    ])
      expect(keysHidden(line), line).toBeUndefined();
  });

  it("leaves the place or the label of a key, as its name or its value says", () => {
    for (const line of [
      "private_key_path=/etc/ssl/private/server2026key01.pem",
      "ssl_private_key: /etc/ssl/private/server2026key01.pem",
      "ssl_private_key: /Users/alice/Keys/server2026key01",
      'private_key = "keys/server2026key01.pem"',
      "api_key_id = 01HZX3K9T2M4N6P8Q0",
      "clientSecretName: prodshop2026credentials",
      "secret_name: prod/shop/database2026credentials",
      "secret: prod/shop/database2026credentials",
      "auth_token_url=/oauth2/v3/token4realms2026",
      `password_hash=${"5f4dcc3b".repeat(4)}`,
    ])
      expect(keysHidden(line), line).toBeUndefined();
  });

  it("leaves everyday words as they are", () => {
    for (const line of [
      ...everydayLines(),
      "use xai-grok-4-fast-reasoning for the shop, and gpt-5.5-mini-2026-04-23 for the rest",
      "pip install sk-learn hf_transfer; npm run build:v2",
      "commit 9f8e7d6c5b4a39281706f5e4d3c2b1a0 and 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      "the sk- prefix, ghp_ tokens and AIza",
      "",
    ])
      expect(keysHidden(line), line).toBeUndefined();
  });

  it("keeps the words around it, the end of the sentence and every line", () => {
    const key = `sk-proj-${body(40)}`;
    expect(withHiddenKeys(`take ${key}, not ${key}.\nthen "${key}" now`)).toBe(
      'take sk-proj-••••••, not sk-proj-••••••.\nthen "sk-proj-••••••" now',
    );
    expect(keysHidden(`take ${key}  `)?.isLast).toBe(true);
    expect(keysHidden(`take ${key} now`)?.isLast).toBe(false);
  });

  it("keeps the cursor where it is in the text", () => {
    const key = `gsk_${body(40)}`;
    const text = `a ${key} b ${key} c`;
    const shown = "a gsk_•••••• b gsk_•••••• c";
    const at = (cursor: number) => keysHidden(text, cursor)?.cursor;
    expect(keysHidden(text)?.text).toBe(shown);
    expect([0, 2].map(at)).toEqual([0, 2]);
    expect(at(2 + key.length)).toBe(shown.indexOf(" b"));
    expect(at(text.lastIndexOf(key))).toBe(shown.lastIndexOf("gsk_"));
    expect(at(text.length)).toBe(shown.length);
    for (let cursor = 0; cursor <= text.length; cursor += 1) {
      expect(at(cursor)).toBeGreaterThanOrEqual(cursor === 0 ? 0 : at(cursor - 1)!);
      expect(at(cursor)).toBeLessThanOrEqual(shown.length);
    }
  });

  it("loads nothing of core", () => {
    const source = readFileSync(new URL("./hidden-keys.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/from "([^"]+)"/gu)].map(([, from]) => from)).toEqual([
      "../own-fields.js",
      "../secret-key-starts.js",
    ]);
    const table = readFileSync(new URL("../secret-key-starts.ts", import.meta.url), "utf8");
    expect(table).not.toMatch(/^import /mu);
  });
});

describe("with the rule of core", () => {
  it("hides the whole keys that have no known beginning as well", async () => {
    const bot = `123456789:${"AA"}${body(33)}`;
    expect(keysHidden(`the bot is ${bot}`)).toBeUndefined();
    await import("./typed-keys.js");
    expect(withHiddenKeys(`the bot is ${bot} now`)).toBe("the bot is •••••• now");
    for (const line of everydayLines()) expect(keysHidden(line), line).toBeUndefined();
  }, 60_000);
});
