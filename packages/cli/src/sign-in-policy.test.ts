/**
 * The managed sign-in rules for the commands that name their provider: a vendor and a key in the environment, a resolved
 * `--backend`, or an address. Every refusal stands next to a rule that allows the same command. Nothing is sent.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MODELS_DEV_PROVIDERS, createProviderFromModel, describeModelRoute } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { GATEWAY_TEST_KEY } from "./chat/gateway-key.test-helper.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { createCliModelProvider } from "./cli-model-providers.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectAuthMode } from "./connect/store.js";
import {
  CONNECT_VENDORS,
  VENDOR_PROFILES,
  vendorApiKeyEnvNames,
} from "./connect/vendor-metadata.js";
import { saveGatewayAuth } from "./gateway-auth-store.js";
import {
  ModelPolicyRefusedError,
  modelRefusal,
  requirePermittedModel,
  servedModelRefusal,
} from "./model-policy.js";
import { resolveOsServeProvider } from "./os-serve-provider.js";
import {
  type CommandSignIn,
  signInAllowedCandidates,
  signInRuleRefusal,
  withTypedOrg,
} from "./sign-in-policy.js";

const FAKE_KEY = ["sk", "sign", "in", "policy", "test"].join("-");
const BLOCKED = /^Blocked by managed settings: /u;

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-sign-in-policy-"));
  env = { HOME: home, OMEGA_HOME: home };
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

function rules(auth: Record<string, unknown>): void {
  const file = path.join(home, "rules.json");
  writeFileSync(file, JSON.stringify({ auth }));
  setManagedSettingsSystemPathForTests(file);
}

async function save(authMode: ConnectAuthMode): Promise<void> {
  await new OmegaConnectStore({ dir: home }).setCredential({
    vendor: "openai",
    authMode,
    secret: new RedactedSecret(FAKE_KEY, "test"),
    source: "manual",
    ...(authMode === "oauth" ? { meta: { chatgptAccountId: "account-of-the-test" } } : {}),
  });
}

describe("a command that takes a vendor and a key of the environment", () => {
  type Case = readonly [model: string, provider: string | undefined, signIn?: CommandSignIn];
  const allows = (auth: Record<string, unknown>, [model, provider, signIn]: Case): boolean => {
    rules(auth);
    const refusal = modelRefusal(env, model, provider, signIn);
    if (refusal !== undefined) expect(refusal).toMatch(BLOCKED);
    return refusal === undefined;
  };

  it("is held against the providers, by whichever name", () => {
    for (const each of [
      ["openai:gpt-4o", undefined],
      ["gpt-4o", "openai"],
    ] as const satisfies readonly Case[]) {
      expect(allows({ allowedProviders: ["anthropic"] }, each)).toBe(false);
      expect(allows({ allowedProviders: ["openai"] }, each)).toBe(true);
    }
    expect(allows({ allowedProviders: ["google"] }, ["gemini-3.5-flash", "gemini"])).toBe(true);
    expect(allows({ allowedProviders: ["cohere"] }, ["cohere:command-r", undefined])).toBe(true);
    expect(allows({ allowedProviders: ["openai"] }, ["cohere:command-r", undefined])).toBe(false);
  });

  it("signs in with a key", () => {
    const each: Case = ["openai:gpt-4o", undefined];
    expect(allows({ allowedLoginMethods: ["oauth-browser"] }, each)).toBe(false);
    expect(allows({ allowedLoginMethods: ["api-key"] }, each)).toBe(true);
    expect(allows({ forceLoginMethod: "oauth-browser" }, each)).toBe(false);
    expect(allows({ forceLoginMethod: "api-key" }, each)).toBe(true);
    const signedIn: Case = ["gpt-5.6-terra", "openai", { method: "oauth-browser" }];
    expect(allows({ allowedLoginMethods: ["oauth-browser"] }, signedIn)).toBe(true);
    expect(allows({ allowedLoginMethods: ["api-key"] }, signedIn)).toBe(false);
  });

  it("goes by the vendor whose address it is given", () => {
    const there: Case = ["x", "openai", { address: "https://openrouter.ai/api/v1" }];
    expect(allows({ allowedProviders: ["openrouter"] }, there)).toBe(true);
    expect(allows({ allowedProviders: ["openai"] }, there)).toBe(false);
    const gateway: Case = ["x", "gateway", { address: "https://api.openai.com/v1" }];
    expect(allows({ allowedProviders: ["openai"] }, gateway)).toBe(true);
    expect(allows({ allowedProviders: ["gateway"] }, gateway)).toBe(true);
    expect(allows({ allowedProviders: ["anthropic"] }, gateway)).toBe(false);
  });

  it("is the Future AGI gateway only at its own address, or at the one of the key or the login", () => {
    const ours = (address?: string): boolean => {
      const each: Case = ["x", "gateway", address === undefined ? {} : { address }];
      expect(allows({ allowedProviders: ["gateway"] }, each)).toBe(true);
      const allowed = allows({ allowedProviders: ["future-agi"] }, each);
      expect(allows({ allowedProviders: ["futureagi"] }, each)).toBe(allowed);
      return allowed;
    };
    expect(ours()).toBe(true);
    expect(ours("https://gateway.futureagi.com/v1")).toBe(true);
    expect(ours("https://api.openai.com/v1")).toBe(false);
    expect(ours("https://futureagi.com.example.test/v1")).toBe(false);
    env["OMEGA_MODEL_BASE_URL"] = "https://models.example.test/v1";
    expect(ours()).toBe(false);
    env["AGENTCC_BASE_URL"] = "https://models.example.test/v1";
    expect(ours()).toBe(true);
  });

  it("may be a server of one's own", () => {
    const own: Case = ["x", "openai", { address: "http://127.0.0.1:8000/v1" }];
    for (const name of ["openai", "gateway", "custom"])
      expect(allows({ allowedProviders: [name] }, own)).toBe(true);
    expect(allows({ allowedProviders: ["anthropic"] }, own)).toBe(false);
    for (const method of ["api-key", "gateway", "custom"])
      expect(allows({ allowedLoginMethods: [method] }, own)).toBe(true);
    expect(allows({ allowedLoginMethods: ["oauth-browser"] }, own)).toBe(false);
  });

  it("is a usage error, and the offline echo is never one", () => {
    rules({ allowedProviders: ["anthropic"], forceLoginMethod: "oauth-browser" });
    expect(() => requirePermittedModel(env, "openai:gpt-4o")).toThrow(ModelPolicyRefusedError);
    expect(() => requirePermittedModel(env, "echo")).not.toThrow();
  });
});

describe("--backend, in every command that resolves it as omega run does", () => {
  const backend = async (auth: Record<string, unknown>, ...args: string[]) => {
    rules(auth);
    const resolved = await resolveBackendProvider(["--backend", ...args], env);
    if (resolved.ok) return undefined;
    expect(resolved.message).toMatch(BLOCKED);
    expect(resolved.exitCode).toBe(2);
    return resolved.message;
  };

  it.each([
    ["a saved key", "apiKey", "api-key", "oauth-browser"],
    ["a saved sign-in", "oauth", "oauth-browser", "api-key"],
  ] as const)("%s", async (_name, mode, used, other) => {
    await save(mode);
    expect(await backend({ allowedProviders: ["anthropic"] }, "openai")).toContain('"openai"');
    expect(await backend({ allowedProviders: ["openai"] }, "openai")).toBeUndefined();
    expect(await backend({ allowedLoginMethods: [other] }, "openai")).toContain(used);
    expect(await backend({ allowedLoginMethods: [used] }, "openai")).toBeUndefined();
  });

  it("a key in the environment, also of a vendor that only the core routes", async () => {
    env["OPENAI_API_KEY"] = FAKE_KEY;
    env["COHERE_API_KEY"] = FAKE_KEY;
    for (const args of [["openai"], ["cohere", "--model", "command-r"]]) {
      expect(await backend({ allowedProviders: ["anthropic"] }, ...args)).toContain(args[0]);
      expect(await backend({ allowedProviders: [args[0]!] }, ...args)).toBeUndefined();
      expect(await backend({ allowedLoginMethods: ["api-key"] }, ...args)).toBeUndefined();
      expect(await backend({ forceLoginMethod: "oauth-browser" }, ...args)).toContain("api-key");
    }
  });

  it("a local server, and the offline echo", async () => {
    expect(await backend({ allowedLoginMethods: ["custom"] }, "ollama")).toBeUndefined();
    expect(await backend({ allowedLoginMethods: ["api-key"] }, "ollama")).toContain("custom");
    expect(await backend({ allowedProviders: ["anthropic"] }, "echo")).toBeUndefined();
    env["OLLAMA_API_KEY"] = FAKE_KEY; // one that asks for a key is both
    for (const method of ["custom", "api-key"])
      expect(await backend({ allowedLoginMethods: [method] }, "ollama")).toBeUndefined();
    expect(await backend({ allowedLoginMethods: ["gateway"] }, "ollama")).toContain("not allowed");
  });

  it("omega os serve asks the same", async () => {
    await save("apiKey");
    rules({ allowedProviders: ["anthropic"] });
    const refused = await resolveOsServeProvider({ backend: "openai", env });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toMatch(BLOCKED);
    rules({ allowedProviders: ["openai"], allowedLoginMethods: ["api-key"] });
    expect((await resolveOsServeProvider({ backend: "openai", env })).ok).toBe(true);
  });
});

describe("the candidates of an automatic choice", () => {
  const candidates = [
    { vendor: "openai", configured: true, authMode: "oauth" },
    { vendor: "groq", configured: true, authMode: "apiKey" },
    { vendor: "google", configured: true },
    { vendor: "ollama", configured: true },
    { vendor: "gateway", configured: true },
    { vendor: "xai", configured: false },
  ] as const;
  const left = (auth: Record<string, unknown>, inUse?: string): string[] => {
    rules(auth);
    return signInAllowedCandidates(candidates, env, inUse)
      .filter((candidate) => candidate.configured)
      .map((candidate) => candidate.vendor);
  };

  it("are those the rules allow, by provider and by how each signs in", () => {
    env["GEMINI_API_KEY"] = FAKE_KEY;
    expect(left({})).toEqual(["openai", "groq", "google", "ollama", "gateway"]);
    expect(left({ allowedProviders: ["openai", "google"] })).toEqual(["openai", "google"]);
    expect(left({ allowedLoginMethods: ["oauth-browser"] })).toEqual(["openai"]);
    expect(left({ allowedLoginMethods: ["custom"] })).toEqual(["ollama", "gateway"]);
    expect(left({ forceLoginMethod: "gateway" })).toEqual(["gateway"]);
  });

  it("keep a sign-in whose key may answer instead, and the provider in use", () => {
    expect(left({ forceLoginMethod: "api-key" })).not.toContain("openai");
    env["OPENAI_API_KEY"] = FAKE_KEY;
    expect(left({ forceLoginMethod: "api-key" })).toContain("openai");
    expect(left({ allowedProviders: ["groq"] }, "gateway")).toEqual(["groq", "gateway"]);
  });
});

/** The variables from which core reads a key or an address for `vendor`. */
function variablesOf(vendor: string): readonly string[] {
  try {
    return describeModelRoute(`${vendor}:any`, { env: {} }).requiredEnv.flat();
  } catch {
    return [];
  }
}

/** Whose key core really sends for `vendor`; undefined when it builds no provider from these variables. */
function payer(
  vendor: string,
  keys: NodeJS.ProcessEnv,
): ReturnType<typeof createProviderFromModel>["billingSource"] {
  try {
    return createProviderFromModel(`${vendor}:any`, { env: keys }).billingSource;
  } catch {
    return undefined;
  }
}

describe("the gateway's one key, which answers for a provider without a key", () => {
  it("is permitted by a list that names the gateway, and gives way to every key of the provider's own", async () => {
    env["AGENTCC_API_KEY"] = GATEWAY_TEST_KEY;
    const oneKey = { oneKey: "environment" } as const;
    for (const [vendor, model, keys] of [
      ["openai", "gpt-4o", ["OPENAI_API_KEY"]],
      ["cohere", "command-r", ["COHERE_API_KEY", "CO_API_KEY"]],
    ] as const) {
      for (const name of ["future-agi", "futureagi", "gateway"]) {
        rules({ allowedProviders: [name] });
        expect(modelRefusal(env, model, vendor, oneKey), `${vendor} under ${name}`).toBeUndefined();
      }
      for (const name of ["groq", vendor]) {
        rules({ allowedProviders: [name] }); // the request goes to Future AGI, which neither list names
        expect(modelRefusal(env, model, vendor, oneKey)).toMatch(
          /Provider "gateway" is not permitted .* no key for \w+ here, so your AGENTCC_API_KEY/u,
        );
      }
      rules({ allowedProviders: ["future-agi"] });
      for (const key of keys) {
        env[key] = FAKE_KEY;
        expect(modelRefusal(env, model, vendor, oneKey), key).toContain(`Provider "${vendor}"`);
        Reflect.deleteProperty(env, key);
      }
    }
    const args = ["--backend", "openai", "--model", "gpt-4o"];
    expect(await resolveBackendProvider(args, env)).toMatchObject({ ok: true });
  });

  it("gives way to a provider's own key in every variable that core reads, for every provider core knows", () => {
    rules({ allowedProviders: ["future-agi"] });
    const names = new Set([
      ...MODELS_DEV_PROVIDERS.map(({ id }) => id),
      ...Object.keys(VENDOR_PROFILES),
      ...["cohere", "pplx", "sonar", "glm", "zhipu", "togetherai", "hf"],
    ]);
    const tried: string[] = [];
    const wrong: string[] = [];
    for (const vendor of names) {
      for (const variable of [undefined, ...variablesOf(vendor)]) {
        const keys = { ...env, AGENTCC_API_KEY: GATEWAY_TEST_KEY };
        if (variable !== undefined) Object.assign(keys, { [variable]: FAKE_KEY });
        const pays = payer(vendor, keys);
        if (pays === undefined) continue;
        const refused = modelRefusal(keys, "any", vendor, { oneKey: "environment" }) !== undefined;
        tried.push(`${vendor} ${variable}`);
        if (refused !== (pays !== "managed")) wrong.push(`${vendor} ${variable}: ${pays}`);
      }
    }
    expect(wrong).toEqual([]);
    for (const own of [
      "perplexity PPLX_API_KEY",
      "zai ZHIPU_API_KEY",
      "together TOGETHER_AI_API_KEY",
      "huggingface HUGGINGFACEHUB_API_TOKEN",
      "cohere CO_API_KEY",
    ])
      expect(tried).toContain(own);
    expect(tried.length).toBeGreaterThan(200);
    // With the one key alone the request goes to Future AGI, so a list with the provider's name does not permit it.
    const one = { ...env, AGENTCC_API_KEY: GATEWAY_TEST_KEY };
    for (const vendor of ["minimax", "moonshotai", "friendli", "databricks", "perplexity"]) {
      rules({ allowedProviders: [vendor] });
      expect(modelRefusal(one, "any", vendor, { oneKey: "environment" }), vendor).toContain(
        'Provider "gateway" is not permitted',
      );
    }
  });

  it("never answers under a list that leaves Future AGI out, for every provider and each key the CLI or core reads", async () => {
    const vendors = new Set([...MODELS_DEV_PROVIDERS.map(({ id }) => id), ...CONNECT_VENDORS]);
    const [wrong, seen]: [string[], Set<string>] = [[], new Set()];
    for (const vendor of vendors) {
      const cli = CONNECT_VENDORS.find((each) => each === vendor);
      const variables = [...variablesOf(vendor), ...(cli ? vendorApiKeyEnvNames(cli) : [])];
      for (const variable of new Set([undefined, ...variables])) {
        const keys = { ...env, AGENTCC_API_KEY: GATEWAY_TEST_KEY };
        if (variable !== undefined) Object.assign(keys, { [variable]: FAKE_KEY });
        // A command that lets core build the provider, and a chat, whose own ways to sign in come first.
        const args = ["--model", `${vendor}/any`, "--max-retries", "0"];
        const chat = await resolveChatBackend({ env: keys }, args);
        for (const [how, pays] of [
          ["command", payer(vendor, keys)],
          ["chat", chat.ok ? chat.provider.billingSource : undefined],
        ] as const) {
          if (pays !== "managed") continue;
          seen.add(`${how} ${vendor} ${variable}`);
          for (const [name, permitted] of [
            [vendor, false],
            ["future-agi", true],
          ] as const) {
            rules({ allowedProviders: [name] });
            const refusal =
              how === "command"
                ? modelRefusal(keys, "any", vendor, { oneKey: "environment" })
                : chat.ok && signInRuleRefusal(keys, chat, vendor);
            if (!refusal !== permitted) wrong.push(`${how} ${vendor} ${variable} [${name}]`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    for (const how of ["command", "chat"])
      expect([...seen]).toContain(`${how} digitalocean DIGITALOCEAN_API_KEY`);
    expect(seen.size).toBeGreaterThan(200);
    rules({ allowedProviders: ["digitalocean"] });
    const both = { ...env, AGENTCC_API_KEY: GATEWAY_TEST_KEY, DIGITALOCEAN_API_KEY: FAKE_KEY };
    expect(modelRefusal(both, "any", "digitalocean", { oneKey: "environment" })).toContain(
      "and not the key in DIGITALOCEAN_API_KEY. A chat with --backend digitalocean uses that one.",
    );
    const own = ["--backend", "digitalocean", "--model", "any"];
    expect(await resolveBackendProvider(own, both)).toMatchObject({ ok: true });
    // The automatic choice of a chat takes that key as well, so the provider stays a candidate.
    const candidate = [{ vendor: "digitalocean", configured: true }];
    expect(signInAllowedCandidates(candidate, both, undefined)).toEqual(candidate);
  }, 120_000);

  it("gives way to such a key for a named backend as well, by the list and by the login method", async () => {
    env["AGENTCC_API_KEY"] = GATEWAY_TEST_KEY;
    for (const [vendor, variable] of [
      ["perplexity", "PPLX_API_KEY"],
      ["zai", "ZHIPU_API_KEY"],
      ["friendli", "FRIENDLI_TOKEN"],
    ] as const) {
      const starts = async (auth: Record<string, unknown>) => {
        rules(auth);
        return (await resolveBackendProvider(["--backend", vendor, "--model", "any"], env)).ok;
      };
      const list = { allowedProviders: ["future-agi"] };
      expect(await starts(list), vendor).toBe(true);
      env[variable] = FAKE_KEY;
      expect(await starts(list), variable).toBe(false);
      expect(await starts({ allowedLoginMethods: ["gateway"] }), variable).toBe(false);
      expect(await starts({ allowedProviders: [vendor] }), variable).toBe(true);
      expect(await starts({ allowedLoginMethods: ["api-key"] }), variable).toBe(true);
    }
  });

  it("does not count where it is not known which key is sent", () => {
    env["AGENTCC_API_KEY"] = GATEWAY_TEST_KEY;
    rules({ allowedProviders: ["future-agi"] });
    // A program that is started with variables from a file (`omega hub run --env-file`).
    expect(modelRefusal(env, "openai:gpt-4o")).toContain('Provider "openai" is not permitted');
    const served = servedModelRefusal(env);
    const built = (options: {
      readonly apiKey?: string;
      readonly oneKey?: boolean;
      readonly own?: string;
    }) =>
      createProviderFromModel("openai:gpt-4o", {
        env: { ...env, ...(options.own === undefined ? {} : { OPENAI_API_KEY: options.own }) },
        ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        ...(options.oneKey === undefined ? {} : { oneKey: options.oneKey }),
      });
    expect(served(built({}))).toBeUndefined();
    expect(served(built({ own: FAKE_KEY, oneKey: true }))).toBeUndefined();
    for (const own of [{ apiKey: FAKE_KEY }, { own: FAKE_KEY }, { own: FAKE_KEY, oneKey: false }])
      expect(served(built(own))).toContain('Provider "openai" is not permitted');
    expect(served({ id: "openai:gpt-4o" })).toContain('Provider "openai" is not permitted');
    rules({ allowedProviders: ["openai"] });
    expect(served(built({}))).toContain(
      "The request would go to Future AGI, with AGENTCC_API_KEY.",
    );
    expect(served(built({ apiKey: FAKE_KEY }))).toBeUndefined();
    expect(modelRefusal(env, "openai:gpt-4o", undefined, { oneKey: "none" })).toBeUndefined();
    rules({ allowedLoginMethods: ["gateway"] });
    expect(served(built({ own: FAKE_KEY, oneKey: true }))).toBeUndefined();
    expect(served(built({ apiKey: FAKE_KEY }))).toContain('Login method "api-key"');
    expect(modelRefusal(env, "openai:gpt-4o", undefined, { oneKey: "none" })).toContain(
      '"api-key"',
    );
  });

  it("is not meant by a command that was given another key", async () => {
    env["AGENTCC_API_KEY"] = GATEWAY_TEST_KEY;
    env["MY_KEY"] = FAKE_KEY;
    const args = ["--model", "gpt-4o"];
    const own = [...args, "--api-key-env", "MY_KEY"];
    rules({ allowedProviders: ["future-agi"] });
    expect(createCliModelProvider("openai", args, env)).toBeDefined();
    expect(() => createCliModelProvider("openai", own, env)).toThrow('Provider "openai"');
    rules({ allowedProviders: ["openai"] });
    expect(createCliModelProvider("openai", own, env)).toBeDefined();
    // A provider of the person's own, whose key is in a variable of their own.
    const file = path.join(home, "providers.json");
    const mine = { id: "mine", label: "Mine", kind: "openai-compatible", apiKeyEnv: "MY_KEY" };
    const server = { baseUrl: "https://mine.example/v1", defaultModel: "m", models: ["m"] };
    writeFileSync(file, JSON.stringify({ providers: [{ ...mine, ...server }] }));
    env["OMEGA_PROVIDERS_FILE"] = file;
    for (const [name, ok] of [
      ["future-agi", false],
      ["mine", true],
    ] as const) {
      rules({ allowedProviders: [name] });
      expect(await resolveBackendProvider(["--backend", "mine"], env), name).toMatchObject({ ok });
    }
  });
});

describe("the saved Future AGI login", () => {
  it("is held to the rules as --backend gateway is, also when nobody named it", async () => {
    const login = { authMode: "device", accessToken: FAKE_KEY } as const;
    const user = { id: "user", email: "user@example.test", name: "User" };
    const org = { id: "org", name: "Org", plan: "free" };
    saveGatewayAuth({ ...login, gatewayUrl: "https://gateway.futureagi.com", user, org }, env);
    for (const [auth, permitted] of [
      [{ allowedProviders: ["groq"] }, false],
      [{ allowedProviders: ["future-agi"] }, true],
      [{ allowedProviders: ["gateway"] }, true],
      [{ allowedLoginMethods: ["api-key"] }, false],
      [{ allowedLoginMethods: ["gateway"] }, true],
      [{ forceOrgId: "org-a" }, false],
    ] as const) {
      rules(auth);
      const found = await resolveChatBackend({ env }, []);
      expect(found.ok).toBe(true);
      if (!found.ok) return;
      expect(signInRuleRefusal(env, found, undefined) === undefined).toBe(permitted);
      const named = await resolveBackendProvider(["--backend", "gateway", "--model", "m"], env);
      expect(named.ok).toBe(permitted);
    }
  });

  it("does not make room for Future AGI by its address, only for another server", async () => {
    Object.assign(env, { OMEGA_CHAT_LIVE: "1", OMEGA_MODEL: "m", OMEGA_MODEL_API_KEY: FAKE_KEY });
    rules({ allowedProviders: ["groq"] });
    for (const [address, permitted] of [
      ["https://gateway.futureagi.com/v1", false],
      ["http://models.example.test:8000/v1", true],
    ] as const) {
      env["OMEGA_MODEL_BASE_URL"] = address;
      const found = await resolveChatBackend({ env }, []);
      if (!found.ok) throw new Error(found.message);
      const refusal = signInRuleRefusal(env, found, found.resolvedCredentialVendor);
      expect(refusal === undefined, address).toBe(permitted);
    }
  });
});

describe("the organization of --org", () => {
  it("is the one that every later question to the rules is about", () => {
    const io = { env };
    expect(withTypedOrg(io, "org-a")).toBe(io); // no rules: nothing changes
    rules({ forceOrgId: "org-a" });
    expect(withTypedOrg(io, undefined)).toBe(io);
    const groq = { vendor: "groq", configured: true };
    const permitted = (org: string) =>
      signInAllowedCandidates([groq], withTypedOrg(io, org).env, undefined).length;
    expect([permitted("org-a"), permitted("org-b")]).toEqual([1, 0]);
    expect(env["OMEGA_ORG_ID"]).toBeUndefined();
  });
});
