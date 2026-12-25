import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { GATEWAY_TEST_KEY } from "./gateway-key.test-helper.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-typed-key-rules-"));
  setManagedSettingsSystemPathForTests(path.join(home, "rules.json"));
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

const LUNA = ["--model", "openai/gpt-6-luna"];
const ANTHROPIC = { allowedProviders: ["anthropic"] };

/** Why a chat with these arguments does not start under `auth`, or undefined when it does. */
async function refusal(auth: object, args: string[], keys: Record<string, string>) {
  writeFileSync(path.join(home, "rules.json"), JSON.stringify({ auth }));
  const env = { HOME: home, OMEGA_HOME: home, ...keys } as NodeJS.ProcessEnv;
  const input = { args, workspaceRoot: home, env };
  const before = evaluateChatManagedLaunchPolicy({ ...input, preflightOnly: true });
  if (!before.ok) return before.reason;
  const startup = await resolveChatStartupRuntime([...args], { env, workspace: home });
  if (!startup.ok) throw new Error(startup.message);
  const { chatVendor } = startup.runtime;
  const after = evaluateChatManagedLaunchPolicy({
    ...input,
    started: startup.runtime,
    ...(chatVendor !== undefined ? { resolvedVendor: chatVendor } : {}),
  });
  return after.ok ? undefined : after.reason;
}

it("holds the company's rules for `--model <provider>/<model>` as for --backend <provider>", async () => {
  for (const [vendor, model, keys] of [
    ["openai", "gpt-6-luna", { OPENAI_API_KEY: "key" }],
    ["groq", "llama-3.3-70b-versatile", { GROQ_API_KEY: "key" }],
  ] as const) {
    for (const [auth, reason] of [
      [{ allowedProviders: ["anthropic"] }, `Provider "${vendor}" is not permitted`],
      [{ allowedProviders: [vendor] }, undefined],
      [{ allowedLoginMethods: ["api-key"] }, undefined],
      [{ allowedLoginMethods: ["oauth-browser"] }, 'Login method "api-key" is not allowed'],
      [{ forceLoginMethod: "oauth-browser" }, 'requires login method "oauth-browser"'],
    ] as const) {
      const text = `${vendor} ${JSON.stringify(auth)}`;
      const typed = await refusal(auth, ["--model", `${vendor}/${model}`], keys);
      expect(typed, text).toBe(await refusal(auth, ["--backend", vendor, "--model", model], keys));
      if (reason === undefined) expect(typed, text).toBeUndefined();
      else expect(typed, text).toContain(reason);
    }
  }
});

it("counts a saved key as a key", async () => {
  await new OmegaConnectStore({ dir: home, env: { OMEGA_HOME: home } }).setCredential({
    vendor: "groq",
    authMode: "apiKey",
    secret: new RedactedSecret("key", "test"),
    source: "login",
    meta: {},
  });
  const typed = ["--model", "groq/llama-3.3-70b-versatile"];
  expect(await refusal({ allowedProviders: ["openai"] }, typed, {})).toContain('Provider "groq"');
  expect(await refusal({ allowedProviders: ["groq"] }, typed, {})).toBeUndefined();
});

it("refuses before a chat opens, unless something saved may answer instead", () => {
  const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
  const before = (more: Record<string, string> = {}) => {
    writeFileSync(path.join(home, "rules.json"), JSON.stringify({ auth: ANTHROPIC }));
    const input = { args: LUNA, workspaceRoot: home, env: { ...env, ...more } };
    return evaluateChatManagedLaunchPolicy({ ...input, preflightOnly: true }).ok;
  };
  expect(before()).toBe(false);
  expect(before({ AGENTCC_API_KEY: GATEWAY_TEST_KEY })).toBe(true);
  mkdirSync(path.join(home, ".omega"));
  writeFileSync(path.join(home, ".omega", "chat.config.json"), '{"backend":"anthropic"}');
  expect(before()).toBe(true);
});

it("goes by the saved backend's key when that answers for a typed `ollama/<model>`, as in 1.9.0", async () => {
  const own = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_API_KEY: "key" };
  const save = (config: object) =>
    writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
  save({ backend: "openai" });
  for (const name of ["ollama/qwen3", "lmstudio/qwen3", "gateway/qwen3", "openai/qwen3", "qwen3"]) {
    const typed = ["--model", name];
    expect(await refusal({ allowedLoginMethods: ["api-key"] }, typed, own), name).toBeUndefined();
    expect(await refusal({ forceLoginMethod: "api-key" }, typed, own), name).toBeUndefined();
    for (const auth of [
      { allowedLoginMethods: ["oauth-browser"] },
      { allowedProviders: ["anthropic"] },
    ])
      expect(await refusal(auth, typed, own), `${name} ${JSON.stringify(auth)}`).toBeDefined();
  }
  // Nothing saved: the local server that is named answers.
  save({});
  for (const name of ["ollama/qwen3", "lmstudio/qwen3"])
    expect(await refusal({ allowedLoginMethods: ["api-key"] }, ["--model", name], own)).toContain(
      'Login method "custom" is not allowed',
    );
});

it("lets the gateway's one key answer for a typed provider where the list permits the gateway, as in 1.9.0", async () => {
  const oneKey = { AGENTCC_API_KEY: "sk-agentcc-test-fixture-12345678" };
  for (const name of ["future-agi", "futureagi", "gateway"])
    expect(await refusal({ allowedProviders: [name] }, LUNA, oneKey), name).toBeUndefined();
  // The request goes to Future AGI, so a list with another name does not permit it, also not the typed one.
  for (const name of ["anthropic", "openai"])
    expect(await refusal({ allowedProviders: [name] }, LUNA, oneKey), name).toContain(
      'Provider "gateway" is not permitted',
    );
  // A key of the provider's own is the one sent, so the list has to permit that provider.
  const only = { allowedProviders: ["future-agi"] };
  const clova = ["--model", "clova/HCX-005"];
  expect(await refusal(only, clova, oneKey)).toBeUndefined();
  for (const [name, args, key] of [
    ["openai", LUNA, "OPENAI_API_KEY"],
    ["clova", clova, "CLOVA_API_KEY"],
  ] as const)
    expect(await refusal(only, [...args], { ...oneKey, [key]: "key" }), key).toContain(
      `Provider "${name}" is not permitted`,
    );
});
