import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { resolveForgeEmbedder } from "./forge-embedder-consent.js";
import { resolveDefaultEmbedder } from "./model-resolver.js";

/** The managed settings and the provider that memory recall sends text to. No request leaves the test. */
let root: string;
let file: string;
let sent: string[];
let said: string[];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-recall-rules-"));
  file = path.join(root, "managed-settings.json");
  setManagedSettingsSystemPathForTests(file);
  sent = [];
  said = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    sent.push(new URL(String(input instanceof Request ? input.url : input)).hostname);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  });
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said.push(String(text));
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

const auth = (rules: object) => writeFileSync(file, JSON.stringify({ auth: rules }));
const only = (...allowedProviders: string[]) => auth({ allowedProviders });
const embedder = (env: Record<string, string>) =>
  resolveDefaultEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", ...env } });

function vertexKey(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = path.join(root, "vertex.json");
  writeFileSync(
    key,
    JSON.stringify({
      type: "service_account",
      project_id: "made-up",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      client_email: "made-up@made-up.example",
      token_uri: "https://oauth2.googleapis.com/token",
    }),
  );
  return key;
}

const OPENAI = { OPENAI_API_KEY: "test-openai" };
const BEDROCK = { AWS_BEARER_TOKEN_BEDROCK: "test-bedrock", AWS_REGION: "us-east-1" };
const AZURE = {
  AZURE_OPENAI_ENDPOINT: "https://made-up.openai.azure.com",
  AZURE_OPENAI_API_KEY: "test-azure",
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "text-embedding-3-small",
};
const PROVIDERS: readonly (readonly [
  provider: string,
  names: readonly string[],
  env: () => Record<string, string>,
])[] = [
  ["openai", ["openai"], () => OPENAI],
  ["cohere", ["cohere"], () => ({ COHERE_API_KEY: "test-cohere" })],
  ["gemini", ["gemini", "google"], () => ({ GEMINI_API_KEY: "test-gemini" })],
  ["bedrock", ["bedrock"], () => BEDROCK],
  ["azure", ["azure"], () => AZURE],
  ["vertex", ["vertex"], () => ({ GOOGLE_APPLICATION_CREDENTIALS: vertexKey() })],
  ["ollama", ["ollama"], () => ({ OMEGA_EMBEDDER: "ollama" })],
];

describe("the provider of memory recall under managed settings", () => {
  it.each(PROVIDERS)("%s is taken only when the list allows it", (provider, names, keys) => {
    const env = keys();
    expect(embedder(env)).toBeDefined();
    for (const name of names) {
      only("anthropic", name);
      expect(embedder(env), name).toBeDefined();
    }
    expect(said).toEqual([]);
    only("anthropic");
    expect(embedder(env)).toBeUndefined();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`omega: memory recall may not use ${provider}: Provider "`);
    expect(said[0]).toMatch(
      /is not permitted by managed policy \(allowed: anthropic\).*stays lexical\.\n$/u,
    );
    expect(sent).toEqual([]);
  });

  it("goes by the rule about sign-ins, and by a file that cannot be read", () => {
    for (const env of [OPENAI, BEDROCK, AZURE]) {
      auth({ allowedLoginMethods: ["api-key"] });
      expect(embedder(env)).toBeDefined();
      auth({ allowedLoginMethods: ["oauth-browser"] });
      expect(embedder(env)).toBeUndefined();
    }
    expect(said.join("")).toContain('Login method "api-key" is not allowed');
    said.length = 0;
    writeFileSync(file, "{ not json");
    expect(embedder(OPENAI)).toBeUndefined();
    expect(said.join("")).toContain(
      "no provider may be used while the managed settings cannot be read; ",
    );
  });

  it("does not take the next provider in place of a refused one", () => {
    only("google");
    const both = { ...OPENAI, GEMINI_API_KEY: "test-gemini", AGENTCC_API_KEY: "test-gateway" };
    expect(embedder(both)).toBeUndefined();
    expect(said).toEqual([
      'omega: memory recall may not use openai: Provider "openai" is not permitted by managed policy (allowed: google). ' +
        "Name a provider that is allowed in OMEGA_EMBEDDER; memory recall stays lexical.\n",
    ]);
    expect(embedder({ ...both, OMEGA_EMBEDDER: "gemini" })?.id).toContain("gemini");
  });

  it("leaves the rules about an organization to the place where the chat signs in", () => {
    for (const rule of [{ forceOrgId: "acme" }, { allowedOrgIds: ["acme", "other"] }]) {
      auth(rule);
      expect(embedder(OPENAI), JSON.stringify(rule)).toBeDefined();
    }
    expect(said).toEqual([]);
    auth({ forceOrgId: "acme", allowedProviders: ["anthropic"] });
    expect(embedder(OPENAI)).toBeUndefined();
  });

  it("is told in one line by the tool forge, which uses the same choice", () => {
    only("anthropic");
    const lines: string[] = [];
    const stderr = { write: (text: string) => lines.push(text) };
    expect(
      resolveForgeEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", ...OPENAI }, stderr }),
    ).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Provider "openai" is not permitted by managed policy');
    expect(lines[0]).toContain("finds earlier forged tools by spelling");
    expect(said).toEqual([]);
  });

  it("asks about a server of the person's own as the chat does", () => {
    const own = { ...OPENAI, OPENAI_BASE_URL: "https://own.example/v1" };
    for (const name of ["openai", "custom", "gateway"]) {
      only(name);
      expect(embedder(own), name).toBeDefined();
    }
    only("anthropic");
    expect(embedder(own)).toBeUndefined();
  });

  it.each([
    ["openai", "api.openai.com", () => OPENAI],
    ["vertex", "oauth2.googleapis.com", () => ({ GOOGLE_APPLICATION_CREDENTIALS: vertexKey() })],
  ] as const)(
    "a rule written later holds for the next request to %s",
    async (_provider, host, keys) => {
      const recall = embedder(keys())!;
      await recall.embed("first");
      expect(new Set(sent)).toEqual(new Set([host]));
      sent.length = 0;
      said.length = 0;
      only("anthropic");
      await recall.embed("second");
      await recall.embed("third");
      expect(sent).toEqual([]);
      only();
      rmSync(file);
      await recall.embed("fourth");
      expect(sent).toContain(host);
    },
  );
});
