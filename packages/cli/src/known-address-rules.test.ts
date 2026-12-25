/**
 * The managed rules at an address that a person sets. At the server of a provider Omega knows, a deny rule for that provider
 * holds whatever name the requests go by, and an allow rule for it permits as one for that name does. Any other server stays
 * what it was. No request leaves the test.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { evaluateChatManagedLaunchPolicy } from "./chat/managed-launch-policy.js";
import {
  noteAddedProviderAddress as noteConnected,
  setManagedSettingsSystemPathForTests,
} from "./chat/managed-settings.js";
import { vendorAtAddress, VENDOR_PROFILES } from "./connect/vendor-metadata.js";
import { modelCommand } from "./model-command.js";
import { modelRefusal, providerRefusal } from "./model-policy.js";
import { withOwnKey } from "./sign-in-policy.js";

const PROXY = "https://models.acme.example/v1";
const GROQ = "https://api.groq.com/openai/v1";
const MODEL = "llama-3.3-70b-versatile";
let home = "";
const sent: string[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-known-address-"));
  mkdirSync(path.join(home, "omega"));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    sent.push(new URL(String(input instanceof Request ? input.url : input)).hostname);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  });
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllGlobals();
  sent.length = 0;
  rmSync(home, { recursive: true, force: true });
});

function rules(settings: object): void {
  const file = path.join(home, "managed-settings.json");
  writeFileSync(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
}
const environment = (more: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  HOME: home,
  OMEGA_HOME: path.join(home, "omega"),
  OMEGA_MODEL_API_KEY: "test-key",
  OMEGA_MODELS_DEV_REFRESH: "0",
  ...more,
});

/** The other variables that carry an address, and one of a provider that only @omega/core knows. */
const VARIABLES = {
  ollama: "OLLAMA_HOST",
  azure: "AZURE_OPENAI_ENDPOINT",
  "github-copilot": "GH_HOST",
  gitlab: "GITLAB_INSTANCE_URL",
  neon: "NEON_AI_GATEWAY_BASE_URL",
};

const BY_NAME = Object.keys(VARIABLES).map((provider) => `${provider}/*`);

/** Every way to send to `address`: what the rules answer to a command, a script, a chat's start and a provider of a file. */
async function answers(address: string): Promise<Record<string, string | undefined>> {
  const gateway = environment({ OMEGA_MODEL_BASE_URL: address });
  const byName = async (env: NodeJS.ProcessEnv, backend: string): Promise<string | undefined> => {
    const resolved = await resolveBackendProvider(["--backend", backend, "--model", MODEL], env);
    return resolved.ok ? undefined : resolved.message;
  };
  const launch = evaluateChatManagedLaunchPolicy({
    args: ["--backend", "gateway", "--model", MODEL],
    env: gateway,
    workspaceRoot: home,
    preflightOnly: true,
  });
  writeFileSync(
    path.join(home, "omega", "providers.json"),
    JSON.stringify({
      providers: [
        {
          id: "corp",
          label: "Corp",
          defaultModel: MODEL,
          kind: "openai-compatible",
          baseUrl: address,
          apiKeyEnv: "CORP_KEY",
          models: [MODEL],
        },
      ],
    }),
  );
  return {
    "a flag": modelRefusal(environment(), MODEL, "gateway", { address }),
    "a flag, for OpenAI": modelRefusal(environment(), MODEL, "openai", { address }),
    "a flag, for Anthropic": modelRefusal(environment(), MODEL, "anthropic", withOwnKey(address)),
    OMEGA_MODEL_BASE_URL: await byName(gateway, "gateway"),
    OPENAI_BASE_URL: await byName(
      environment({ OPENAI_BASE_URL: address, OPENAI_API_KEY: "test-key" }),
      "openai",
    ),
    ANTHROPIC_BASE_URL: await byName(
      environment({ ANTHROPIC_BASE_URL: address, ANTHROPIC_API_KEY: "test-key" }),
      "anthropic",
    ),
    "a provider of the person's file": await byName(environment({ CORP_KEY: "test-key" }), "corp"),
    "a chat's start": launch.ok ? undefined : launch.reason,
    ...Object.fromEntries(
      Object.entries(VARIABLES).map(([provider, variable]) => [
        variable,
        modelRefusal(environment({ [variable]: address }), MODEL, provider),
      ]),
    ),
  };
}

describe("a server that Omega does not know", () => {
  it("keeps working for a company that allows only the gateway, and stays under the name it is used by", async () => {
    rules({ auth: { allowedProviders: ["gateway"] }, models: { allowlist: ["gateway/*"] } });
    const own = await answers(PROXY);
    for (const way of ["a flag", "OMEGA_MODEL_BASE_URL", "a chat's start"])
      expect(own[way], way).toBeUndefined();
    rules({ models: { denylist: ["groq/*", "openai/*", "anthropic/*"] } });
    const denied = await answers(PROXY);
    for (const way of [
      "a flag",
      "OMEGA_MODEL_BASE_URL",
      "a provider of the person's file",
      "a chat's start",
    ])
      expect(denied[way], way).toBeUndefined();
  });
});

describe("the server of a provider that Omega knows", () => {
  it("is refused by a deny rule for the provider, whatever name sends there", async () => {
    for (const models of [
      { denylist: ["groq/*"] },
      {
        denylist: ["groq:llama*"],
        allowlist: ["gateway/*", "openai/*", "anthropic/*", "corp/*", ...BY_NAME],
      },
    ]) {
      rules({ models });
      for (const [way, answer] of Object.entries(await answers(GROQ)))
        expect(answer, way).toContain(
          'The requests go to a server of Groq, so the rules for "groq" hold.',
        );
    }
    expect(sent).toEqual([]);
  });

  it.each<[string, object]>([
    ["models", { models: { allowlist: ["mistral/*"] } }],
    ["providers", { auth: { allowedProviders: ["mistral"] } }],
  ])("is refused by a list of %s that names neither", async (_what, settings) => {
    rules(settings);
    for (const [way, answer] of Object.entries(await answers(GROQ)))
      expect(answer, way).toContain("not permitted");
  });

  it("is permitted by a list that names the provider, and by one that names what the requests go by", async () => {
    rules({ auth: { allowedProviders: ["groq"] }, models: { allowlist: ["groq/*"] } });
    for (const [way, answer] of Object.entries(await answers(GROQ)))
      expect(answer, way).toBeUndefined();
    rules({
      models: { allowlist: ["gateway/*", "openai/*", "anthropic/*", "corp/*", ...BY_NAME] },
    });
    for (const [way, answer] of Object.entries(await answers(GROQ)))
      expect(answer, way).toBeUndefined();
    // `gateway` is any server given by address: docs/public-docs/chat/managed-settings.md
    rules({ auth: { allowedProviders: ["gateway"] } });
    const byGateway = await answers(GROQ);
    for (const way of ["a flag", "OMEGA_MODEL_BASE_URL", "a chat's start"])
      expect(byGateway[way], way).toBeUndefined();
  });

  it("is refused when one list permits it and the other denies it, under either name", async () => {
    for (const denylist of [["groq/*"], ["gateway/*"]])
      for (const allowlist of [["groq/*"], ["gateway/*"], ["groq/*", "gateway/*"], ["*"]]) {
        rules({ models: { allowlist, denylist } });
        const all = await answers(GROQ);
        for (const way of ["a flag", "OMEGA_MODEL_BASE_URL", "a chat's start"])
          expect(all[way], `${way}, ${allowlist.join()} but not ${denylist.join()}`).toContain(
            "models.denylist",
          );
      }
    expect(sent).toEqual([]);
  });

  it("still goes by a deny rule for the name in use", async () => {
    rules({ models: { denylist: ["gateway/*"] } });
    expect((await answers(GROQ))["a flag"]).toContain("models.denylist");
  });

  it("omega model smoke --base-url sends nothing there", async () => {
    rules({ models: { denylist: ["groq/*"] } });
    const args = ["smoke", "chat-completions-compatible", "--base-url", GROQ, "--model", MODEL];
    await expect(modelCommand(args, { env: environment() } as never)).rejects.toThrow(
      'the rules for "groq" hold',
    );
    expect(sent).toEqual([]);
  });
});

/** Other ways to write `host`, which the program sends to as well. */
const written = (host: string): string[] => [
  `https:${host}/v1`,
  `https:/${host}/v1`,
  `https:\\\\${host}/v1`,
  `HTTPS:///${host}/v1`,
  `https://${host.replaceAll(".", "%2E")}/v1`,
  `https://${host.replaceAll(".", "\u3002")}/v1`,
  `${host}:443`,
  host,
];

it.each(written("api.groq.com"))(
  "a deny rule holds however the address is written: %s",
  async (address) => {
    rules({ models: { denylist: ["groq/*"] } });
    for (const [way, answer] of Object.entries(await answers(address)))
      expect(answer, way).toContain('the rules for "groq" hold');
    expect(sent).toEqual([]);
  },
);

it("a provider of the person's own goes by its own address, also under the name of one that core knows", async () => {
  noteConnected("friendli", GROQ);
  rules({ models: { denylist: ["groq/*"] } });
  expect(modelRefusal(environment(), MODEL, "friendli")).toContain('the rules for "groq" hold');
  noteConnected("friendli", "https://gateway.futureagi.com/v1");
  rules({ auth: { allowedProviders: ["friendli", "openai"] } });
  expect(modelRefusal(environment(), MODEL, "friendli")).toContain("would go to Future AGI");
});

it("a check of a key asks about the server that the key goes to", () => {
  const futureAgi = "https://gateway.futureagi.com/v1";
  rules({ auth: { allowedProviders: ["openai", "corp"] } });
  expect(providerRefusal(environment(), "corp", PROXY)).toBeUndefined();
  expect(providerRefusal(environment(), "corp", futureAgi)).toContain("would go to Future AGI");
  expect(providerRefusal(environment({ OPENAI_BASE_URL: futureAgi }), "openai")).toContain(
    "would go to Future AGI",
  );
  expect(providerRefusal(environment(), "groq")).toContain('Provider "groq" is not permitted');
  rules({ auth: { allowedProviders: ["future-agi"] } });
  expect(providerRefusal(environment(), "corp", futureAgi)).toBeUndefined();
});

describe("Future AGI", () => {
  const FORMS = [
    "https://gateway.futureagi.com/v1",
    "https://gateway.futureagi.com",
    "https://GATEWAY.futureagi.com./v1/",
    "https://eu.gateway.futureagi.com/v1",
    "https://api.futureagi.com/v1",
    "https://futureagi.com:443/v1",
    "https://user:secret@gateway.futureagi.com/v1",
  ];
  it.each([...FORMS, ...written("gateway.futureagi.com")])(
    "gets nothing under a list that does not name it, at %s",
    async (address) => {
      rules({ auth: { allowedProviders: ["openai", "anthropic", "groq", "corp", "custom"] } });
      const all = await answers(address);
      const file = path.join(home, "managed-settings.json");
      for (const [way, answer] of Object.entries(all)) {
        expect(answer, way).toContain("not permitted");
        expect(answer, way).toContain(
          `The request would go to Future AGI. To permit that, an administrator adds "future-agi" or "gateway" to auth.allowedProviders in ${file}.`,
        );
        expect(answer, way).not.toContain("\n");
      }
      expect(sent).toEqual([]);
    },
  );
  it.each(FORMS)("is reached under a list that names it, at %s", async (address) => {
    rules({ auth: { allowedProviders: ["future-agi"] } });
    const all = await answers(address);
    for (const way of ["a flag", "OMEGA_MODEL_BASE_URL", "a chat's start"])
      expect(all[way], way).toBeUndefined();
  });
});

it("knows each provider by its own host and the names under it, and no server of the person's own", () => {
  for (const [vendor, { baseUrl, keyless }] of Object.entries(VENDOR_PROFILES)) {
    if (baseUrl === undefined) continue;
    const address = baseUrl.replace(/\$?\{[^}]+\}/gu, "acme");
    expect(vendorAtAddress(address), address).toBe(keyless === true ? undefined : vendor);
  }
  expect(vendorAtAddress("https://api.openai.com/v1")).toBe("openai");
  expect(vendorAtAddress("https://EU.api.openai.com./v1")).toBe("openai");
  expect(vendorAtAddress("https://api.anthropic.com")).toBe("anthropic");
  for (const other of [
    undefined,
    "",
    "not an address",
    PROXY,
    "https://api.openai.com.acme.example",
    "https://notapi.groq.com.example",
    "https://xapi.groq.com",
    "http://127.0.0.1:8080/v1",
  ])
    expect(vendorAtAddress(other), other).toBeUndefined();
});
