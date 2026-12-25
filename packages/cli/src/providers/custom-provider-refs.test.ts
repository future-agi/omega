import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { OmegaProviderStore } from "./provider-store.js";
import { providersCommand } from "./providers-command.js";

const KEY = "sk-fake-custom-ref-key-31f0";

let home: string;
let env: NodeJS.ProcessEnv;
let store: OmegaProviderStore;
let server: Server;
let origin: string;
let asked: { url: string; key: string | undefined }[];
let answer: { status: number; body: unknown };

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-custom-refs-"));
  env = { OMEGA_HOME: home, PATH: process.env.PATH ?? "" };
  store = new OmegaProviderStore({ env });
  asked = [];
  answer = { status: 200, body: undefined };
  server = createServer((request, response) => {
    asked.push({ url: request.url ?? "", key: request.headers.authorization });
    const type = answer.status === 200 ? "text/event-stream" : "application/json";
    response.writeHead(answer.status, { "content-type": type });
    if (answer.status !== 200) return void response.end(JSON.stringify(answer.body));
    const choice = { index: 0, delta: { content: "ok" }, finish_reason: "stop" };
    response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  resetModelRegistryCache();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
  resetModelRegistryCache();
});

function writeModels(auth: unknown, extra: Record<string, unknown> = {}): void {
  const doc = {
    version: 1,
    providers: { acme: { label: "Acme", baseUrl: origin, auth, defaultModel: "chat-1", ...extra } },
    models: [
      {
        id: "chat-1",
        provider: "acme",
        contextWindow: 200000,
        maxOutputTokens: 32000,
        pricing: { input: 1, output: 4 },
        capabilities: { tools: true, vision: false, reasoning: ["low", "high"] },
      },
      { id: "vendor/chat-2", provider: "acme" },
      { id: "tts-1", provider: "acme" },
    ],
  };
  writeFileSync(path.join(home, "models.json"), JSON.stringify(doc));
}

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await providersCommand(args, {
    env,
    store,
    cacheDir: home,
    stdout: { write: (chunk: string) => (out += chunk) },
    stderr: { write: (chunk: string) => (err += chunk) },
  });
  expect(out + err).not.toContain(KEY);
  return { code, out, err };
}

describe("omega provider check of a custom provider's model", () => {
  it("names the environment variable it takes the key from, and sends nothing", async () => {
    writeModels({ env: "ACME_KEY" });
    env.ACME_KEY = KEY;
    expect(await run("check", "acme/chat-1")).toEqual({
      code: 0,
      err: "",
      out: `key found  acme/chat-1  url=${origin}  credential=env (ACME_KEY)  (not checked with acme; add --live to send a small request)\n`,
    });
    expect(asked).toEqual([]);
  });

  it("names the stored account", async () => {
    const account = await store.addAccount({
      providerId: "acme",
      label: "Acme key",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new (await import("../connect/redacted-secret.js")).RedactedSecret(KEY, "k"),
      },
    });
    writeModels({ credential: account.id });
    const { code, out } = await run("check", "acme/chat-1");
    expect(code).toBe(0);
    expect(out).toContain(`credential=account  account=${account.id}`);
  });

  it("says a keyless provider sends no key, for an id with a slash in it and for the colon form", async () => {
    writeModels("none");
    for (const ref of ["acme/vendor/chat-2", "acme:vendor/chat-2", "ACME/vendor/chat-2"]) {
      const { code, out } = await run("check", ref);
      expect(code, ref).toBe(0);
      expect(out, ref).toBe(
        `ok  acme/vendor/chat-2  url=${origin}  credential=keyless  (nothing was sent; add --live to send a small request)\n`,
      );
    }
  });

  it("names the address requests go to, not the text in the file", async () => {
    writeModels("none", { baseUrl: "https://b\u00fccher.example/v1" });
    for (const command of [
      ["check", "acme/chat-1"],
      ["capabilities", "acme/chat-1"],
      ["catalog", "acme"],
    ]) {
      const { out } = await run(...command);
      expect(out, command[0]).toContain("https://xn--bcher-kva.example/v1");
      expect(out, command[0]).not.toContain("\u00fccher");
    }
  });

  it("exits 1 and names what is missing when there is no key", async () => {
    writeModels({ env: "ACME_KEY" });
    const unset = await run("check", "acme/chat-1");
    expect(unset.code).toBe(1);
    expect(unset.err).toBe("no_credential: No key for acme: $ACME_KEY is not set.\n");
    writeModels({ credential: "acct_acme_gone" });
    resetModelRegistryCache();
    const gone = await run("check", "acme/chat-1");
    expect(gone.code).toBe(1);
    expect(gone.err).toContain("no_credential: ");
    expect(gone.err).toContain("acct_acme_gone was not found");
  });

  it("says when the model is not one the provider lists", async () => {
    writeModels("none");
    const { code, out } = await run("check", "acme/chat-9");
    expect(code).toBe(0);
    expect(out).toContain('"chat-9" is not one of the 3 models listed for acme');
    expect(out).toContain("omega provider discover acme");
  });

  it("asks the provider's own server with --live, and reports what it answered", async () => {
    writeModels({ env: "ACME_KEY" });
    env.ACME_KEY = KEY;
    const active = await run("check", "acme/chat-1", "--live");
    expect(active.code).toBe(0);
    expect(active.out).toBe(
      `active  acme/chat-1  url=${origin}  credential=env (ACME_KEY)  (acme answered a small request with one tool: 200)\n`,
    );
    expect(active.err).toContain("Your provider may charge for it.");
    expect(asked).toEqual([{ url: "/v1/chat/completions", key: `Bearer ${KEY}` }]);

    const unlisted = await run("check", "acme/chat-9", "--live");
    expect(unlisted.code).toBe(0);
    expect(unlisted.out).toContain('"chat-9" is not one of the 3 models listed for acme');

    answer = { status: 401, body: { error: { message: "bad key" } } };
    const refused = await run("check", "acme/chat-1", "--live");
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/^refused {2}acme\/chat-1 /);
    expect(refused.out).toContain("status=HTTP 401");

    answer = { status: 500, body: {} };
    const broken = await run("check", "acme/chat-1", "--live");
    expect(broken.code).toBe(1);
    expect(broken.out).toMatch(/^failed {2}acme\/chat-1 /);
  });

  it("reads a provider in providers.json too", async () => {
    const provider = {
      id: "corp",
      label: "Corp",
      kind: "openai-compatible",
      baseUrl: origin,
      apiKeyEnv: "CORP_KEY",
      defaultModel: "m1",
      models: ["m1"],
    };
    writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [provider] }));
    env.CORP_KEY = KEY;
    const found = await run("check", "corp/m1");
    expect(found.code).toBe(0);
    expect(found.out).toBe(
      "key found  corp/m1  credential=env (CORP_KEY)  (not checked with corp; add --live to send a small request)\n",
    );
    expect(asked).toEqual([]);
    const live = await run("check", "corp/m1", "--live");
    expect(live.out).toMatch(/^active {2}corp\/m1 /u);
    expect(asked).toEqual([{ url: "/v1/chat/completions", key: `Bearer ${KEY}` }]);
  });

  it("says why a provider that is listed cannot be used", async () => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        providers: { acme: { baseUrl: origin } },
        compaction: { autoCompactPercent: 900 },
      }),
    );
    for (const sub of ["check", "capabilities"]) {
      const { code, err } = await run(sub, "acme/chat-1");
      expect(code, sub).toBe(1);
      expect(err, sub).toContain('"acme" is in ');
      expect(err, sub).toContain("compaction.autoCompactPercent");
    }
  });
});

describe("omega provider capabilities of a custom provider's model", () => {
  it("shows what models.json states, and says the rest is unknown", async () => {
    writeModels("none");
    const { code, out } = await run("capabilities", "acme/chat-1");
    expect(code).toBe(0);
    expect(out).toContain(`acme/chat-1   url=${origin}   listed=yes`);
    expect(out).toMatch(/toolCalling\s+yes\s+user/);
    expect(out).toMatch(/visionInput\s+no\s+user/);
    expect(out).toMatch(/reasoning\s+yes\s+user/);
    expect(out).toMatch(/reasoningEffort\s+yes\s+user\s+— low, high/);
    expect(out).toContain("limits: context=200000  output=32000");
    expect(out).toContain("omega models edit chat-1 --provider acme");
  });

  it("gives --json the shape a built-in route has", async () => {
    writeModels("none");
    const { code, out } = await run("capabilities", "acme/chat-1", "--json");
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      ref: { providerId: "acme", modelId: "chat-1" },
      baseUrl: origin,
      modelKnown: true,
      limits: { contextTokens: { value: 200000, source: "user" } },
      price: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 },
      capabilities: {
        toolCalling: { value: "yes", source: "user" },
        streaming: { value: "unknown", source: "user" },
      },
    });
  });
});

describe("omega provider catalog and custom providers", () => {
  it("lists a custom provider, alone and in the full catalog", async () => {
    writeModels({ env: "ACME_KEY" });
    const one = await run("catalog", "acme");
    expect(one.code).toBe(0);
    expect(one.out).toContain("acme  Acme  (custom)");
    expect(one.out).toContain(`${origin}  key=env (ACME_KEY)  default=chat-1`);
    expect(one.out).toContain("models: chat-1, vendor/chat-2, tts-1");
    expect((await run("catalog")).out).toContain("acme  Acme  (custom)");
    const json = JSON.parse((await run("catalog", "acme", "--json")).out) as unknown[];
    expect(json).toEqual([
      {
        id: "acme",
        label: "Acme",
        aliases: [],
        keyless: false,
        custom: true,
        baseUrl: origin,
        defaultModel: "chat-1",
        endpoints: [],
        models: ["chat-1", "vendor/chat-2", "tts-1"],
      },
    ]);
  });

  it("adds the providers to the whole list for a person, and leaves the whole --json list as it was", async () => {
    const before = await run("catalog", "--json");
    writeModels("none");
    resetModelRegistryCache();
    expect(await run("catalog", "--json")).toEqual(before);
  });

  it("says on standard error that a provider is unknown, with the empty answer and exit 0 of before", async () => {
    const text = await run("catalog", "nope");
    expect(text).toMatchObject({ code: 0, out: "" });
    expect(text.err).toContain('No provider "nope"');
    const json = await run("catalog", "nope", "--json");
    expect(json).toMatchObject({ code: 0, out: "[]\n", err: text.err });
  });

  it("says why a listed provider is not in use", async () => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ providers: { acme: { baseUrl: origin } } }),
    );
    expect((await run("catalog", "acme")).err).toContain(
      "provider acme is not in use: no models yet",
    );
  });
});

describe("a reference that names no added provider", () => {
  it("is refused as before", async () => {
    writeModels("none");
    for (const sub of ["check", "capabilities"]) {
      for (const ref of ["nope/chat-1", "gpt-4o"])
        expect((await run(sub, ref)).code, `${sub} ${ref}`).toBe(1);
    }
    const alone = await run("capabilities", "acme");
    expect(alone.code).toBe(1);
    expect(alone.err).toContain("omega provider capabilities acme/chat-1");
  });

  it("is checked with its default model when it names a provider alone", async () => {
    writeModels("none");
    for (const ref of ["acme", "acme/"])
      expect((await run("check", ref)).out, ref).toMatch(/^ok {2}acme\/chat-1 /u);
  });
});
