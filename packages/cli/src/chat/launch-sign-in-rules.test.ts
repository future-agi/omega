/**
 * The company's sign-in rules at the start of `omega chat`, for the credential that really answers: what the arguments say
 * before the start, and what the started session says. Each refusal stands next to a rule that allows the same start. The
 * real resolver runs in a fresh home with fake credentials; nothing is sent.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectAuthMode, type ConnectVendor } from "../connect/store.js";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { GATEWAY_TEST_KEY } from "./gateway-key.test-helper.js";
import { credentialMayAnswer, evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import { refuseEnvKey } from "./unnamed-model.js";

const FAKE_KEY = ["sk", "launch", "rules", "test"].join("-");
const GATEWAY = {
  AGENTCC_API_KEY: GATEWAY_TEST_KEY,
  AGENTCC_BASE_URL: "https://gateway.example/v1",
};

let home: string;
let env: NodeJS.ProcessEnv;
let notices: string[];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-launch-rules-"));
  mkdirSync(path.join(home, "work"));
  env = { HOME: home, OMEGA_HOME: home };
  notices = [];
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

const save = (vendor: ConnectVendor, authMode: ConnectAuthMode) =>
  new OmegaConnectStore({ dir: home }).setCredential({
    vendor,
    authMode,
    secret: new RedactedSecret(FAKE_KEY, "test"),
    source: "manual",
    ...(authMode === "oauth" ? { meta: { chatgptAccountId: "account-of-the-test" } } : {}),
  });

const signInToGateway = () =>
  saveGatewayAuth(
    {
      gatewayUrl: "https://gateway.example.test",
      authMode: "device",
      accessToken: FAKE_KEY,
      user: { id: "user", email: "user@example.test", name: "User" },
      org: { id: "org", name: "Org", plan: "free" },
    },
    env,
  );

/** Why `omega chat` does not start under `auth`, or `undefined` when it does. */
async function launch(
  auth: Record<string, unknown>,
  ...args: readonly string[]
): Promise<string | undefined> {
  const rules = path.join(home, "rules.json");
  writeFileSync(rules, JSON.stringify({ auth }));
  setManagedSettingsSystemPathForTests(rules);
  notices = [];
  const workspaceRoot = path.join(home, "work");
  const before = evaluateChatManagedLaunchPolicy({ args, workspaceRoot, env, preflightOnly: true });
  if (
    !before.ok &&
    !(before.guessedLoginMethod && (await credentialMayAnswer(args, workspaceRoot, env)))
  )
    return before.reason;
  const start = await resolveChatStartupRuntime(
    args,
    { env, workspace: workspaceRoot },
    { onNotice: (line: string) => void notices.push(line) },
  );
  if (!start.ok) return start.actionable.summary;
  const { runtime } = start;
  if (runtime.payerLine !== undefined) notices.push(runtime.payerLine);
  const started = evaluateChatManagedLaunchPolicy({
    args,
    workspaceRoot,
    env,
    resolvedModel: runtime.model,
    started: runtime,
    ...(runtime.chatVendor !== undefined ? { resolvedVendor: runtime.chatVendor } : {}),
  });
  return started.ok ? undefined : started.reason;
}

const only = (...methods: string[]) => ({ allowedLoginMethods: methods });
const from = (...providers: string[]) => ({ allowedProviders: providers });

describe("what the company allows starts", () => {
  it.each([
    ["found by itself", []],
    ["named by --backend", ["--backend", "openai"]],
    ["named by its short name", ["--backend", "codex"]],
    ["named by --model", ["--model", "openai/gpt-4o"]],
    ["found by --model auto", ["--model", "auto"]],
  ])("a saved key, %s", async (_how, args) => {
    await save("openai", "apiKey");
    expect(await launch(only("api-key"), ...args)).toBeUndefined();
    expect(await launch({ forceLoginMethod: "api-key" }, ...args)).toBeUndefined();
    expect(await launch(from("openai"), ...args)).toBeUndefined();
    expect(await launch(only("oauth-browser"), ...args)).toContain('"api-key" is not allowed');
    expect(await launch(only("gateway"), ...args)).toContain('"api-key" is not allowed');
    expect(await launch(from("anthropic"), ...args)).toContain(
      args.includes("auto") ? "allow only these providers: anthropic" : 'Provider "openai"',
    );
  });

  it("a saved sign-in, made in the browser or with a device code", async () => {
    await save("openai", "oauth");
    for (const args of [[], ["--backend", "openai"]]) {
      expect(await launch(only("oauth-browser"), ...args)).toBeUndefined();
      expect(await launch(only("oauth-device"), ...args)).toBeUndefined();
      expect(await launch(only("api-key"), ...args)).toContain('"oauth-browser" is not allowed');
    }
    // Next to a key in the environment, which the sign-in wins over.
    env["OPENAI_API_KEY"] = FAKE_KEY;
    expect(await launch({ forceLoginMethod: "oauth-browser" })).toBeUndefined();
    expect(notices).toEqual([]);
  });

  it("the first permitted saved provider, else the first permitted key, that --model auto finds", async () => {
    const auto = ["--model", "auto"];
    Object.assign(env, { ANTHROPIC_API_KEY: FAKE_KEY, GROQ_API_KEY: FAKE_KEY });
    expect(await launch(from("groq"), ...auto)).toBeUndefined();
    expect(await launch(from("anthropic"), ...auto)).toBeUndefined();
    expect(await launch(from("mistral"), ...auto)).toContain("allow only these providers: mistral");
    expect(notices).toEqual([]);
    await save("openai", "apiKey");
    await save("deepseek", "apiKey");
    expect(await launch(from("deepseek", "groq"), ...auto)).toBeUndefined();
    expect(notices).toEqual([]);
    expect(await launch(from("mistral"), ...auto)).toContain("allow only these providers: mistral");
    // Nothing saved is permitted, so a key variable pays, and a line says so.
    expect(await launch(from("groq"), ...auto)).toBeUndefined();
    expect(notices).toEqual([
      "The managed settings permit none of the saved providers, so Omega uses the key in GROQ_API_KEY, and Groq bills each request.",
    ]);
  });

  it.each([
    ["a saved key", true],
    ["a key in the environment", false],
  ])(
    "%s goes to Future AGI's address only under a list that names it, whoever chose the provider",
    async (_which, saved) => {
      if (saved) await save("openai", "apiKey");
      else env["OPENAI_API_KEY"] = FAKE_KEY;
      const ways = [["--model", "auto"], ["--backend", "openai"], ...(saved ? [[]] : [])];
      for (const args of ways) {
        env["OPENAI_BASE_URL"] = "https://gateway.futureagi.com/v1";
        const refused = await launch(from("openai"), ...args);
        const words = args.includes("auto")
          ? "allow only these providers: openai, and the address set for openai is Future AGI's"
          : "The request would go to Future AGI.";
        expect(refused, args.join(" ")).toContain(words);
        expect(await launch(from("openai", "future-agi"), ...args), args.join(" ")).toBeUndefined();
        delete env["OPENAI_BASE_URL"];
        expect(await launch(from("openai"), ...args), args.join(" ")).toBeUndefined();
      }
    },
  );

  it.each([{ forceOrgId: "org-a" }, { allowedOrgIds: ["org-a"] }])(
    "the permitted provider that --model auto finds, when the organization is right: %o",
    async (org) => {
      const rules = (provider: string) => ({ ...from(provider), ...org });
      const auto = ["--model", "auto"];
      await save("openai", "apiKey");
      env["GROQ_API_KEY"] = FAKE_KEY;
      expect(await launch(rules("groq"), ...auto, "--org", "org-a")).toBeUndefined();
      expect(await launch(rules("groq"), ...auto, "--org=org-a")).toBeUndefined();
      expect(notices).toEqual([expect.stringContaining("the key in GROQ_API_KEY")]);
      env["OMEGA_ORG_ID"] = "org-a";
      expect(await launch(rules("groq"), ...auto)).toBeUndefined();
      expect(await launch(rules("groq"), ...auto, "--org", "org-b")).toContain("org-a");
      delete env["OMEGA_ORG_ID"];
      expect(await launch(rules("groq"), ...auto)).toContain("--org");
      expect(await launch(rules("mistral"), ...auto, "--org", "org-a")).toContain(
        "allow only these providers: mistral",
      );
    },
  );

  it("no key variable the person said no to when --model auto looks for a permitted one", async () => {
    Object.assign(env, { ANTHROPIC_API_KEY: FAKE_KEY, GROQ_API_KEY: FAKE_KEY });
    refuseEnvKey(env, "GROQ_API_KEY");
    const terminal = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      expect(await launch(from("groq"), "--model", "auto")).toContain(
        "allow only these providers: groq",
      );
      const { ANTHROPIC_API_KEY: other, ...rest } = env;
      env = rest;
      expect(await launch(from("groq"), "--model", "auto")).toContain("only a key you said no to");
      env = { ...rest, ANTHROPIC_API_KEY: other };
    } finally {
      if (terminal === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
      else Object.defineProperty(process.stdin, "isTTY", terminal);
    }
    // A script keeps the order it always had: nobody said no for it.
    expect(await launch(from("groq"), "--model", "auto")).toBeUndefined();
  });

  it("a ChatGPT sign-in that answers for a typed openai/<model>", async () => {
    await save("openai-chatgpt", "oauth");
    const args = ["--model", "openai/gpt-5.5"];
    expect(await launch(only("oauth-browser"), ...args)).toBeUndefined();
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ chat: { backend: "openai-chatgpt" } }),
    );
    expect(await launch(only("oauth-browser"), ...args)).toBeUndefined();
    expect(await launch(only("api-key"), ...args)).toContain('"oauth-browser" is not allowed');
  });

  it("a saved ChatGPT sign-in that stays when a typed provider has no key, but not one that has a key", async () => {
    await save("openai-chatgpt", "oauth");
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ chat: { backend: "openai-chatgpt" } }),
    );
    const args = ["--model", "groq/llama-3.3-70b-versatile"];
    expect(await launch(only("oauth-browser"), ...args)).toBeUndefined();
    expect(notices).toEqual([expect.stringContaining("stays on your ChatGPT sign-in")]);
    env.GROQ_API_KEY = FAKE_KEY;
    expect(await launch(only("oauth-browser"), ...args)).toContain('"api-key" is not allowed');
    expect(await launch(only("api-key"), ...args)).toBeUndefined();
  });

  it("a gateway login nobody named, by the same rules as the one that is named", async () => {
    signInToGateway();
    env["OPENAI_API_KEY"] = FAKE_KEY; // a chat that names no provider does not use it without a yes
    expect(await launch(only("gateway"))).toBeUndefined();
    for (const name of ["gateway", "future-agi", "futureagi"])
      expect(await launch(from(name))).toBeUndefined();
    for (const [rules, reason] of [
      [only("api-key"), '"gateway" is not allowed'],
      [from("openai"), 'Provider "gateway" is not permitted'],
    ] as const) {
      const refused = await launch(rules);
      expect(refused).toContain(reason);
      expect(refused).toContain("with --backend openai."); // the key works when its provider is named
    }
    expect(await launch(only("api-key"), "--backend", "openai")).toBeUndefined();
    for (const name of ["gateway", "omega", "futureagi"]) {
      expect(await launch(from("gateway"), "--backend", name)).toBeUndefined();
      expect(await launch(from("future-agi"), "--backend", name)).toBeUndefined();
      expect(await launch(from("openai"), "--backend", name)).toContain(`Provider "`);
    }
    env["OMEGA_MODEL_BASE_URL"] = "https://models.example.test/v1"; // another server answers for the backend `gateway`
    env["OMEGA_MODEL_API_KEY"] = FAKE_KEY;
    for (const name of ["gateway", "omega"]) {
      expect(await launch(from("gateway"), "--backend", name)).toBeUndefined();
      expect(await launch(from("future-agi"), "--backend", name)).toContain(`Provider "`);
    }
  });

  it("Future AGI by an address nobody named, also without a login, but not another server", async () => {
    Object.assign(env, { OMEGA_CHAT_LIVE: "1", OMEGA_MODEL: "m", OMEGA_MODEL_API_KEY: FAKE_KEY });
    env["OMEGA_MODEL_BASE_URL"] = "https://gateway.futureagi.com/v1";
    expect(await launch(from("groq"))).toContain('Provider "gateway" is not permitted');
    for (const name of ["gateway", "future-agi", "futureagi"])
      expect(await launch(from(name))).toBeUndefined();
    env["OMEGA_MODEL_BASE_URL"] = "http://models.example.test:8000/v1";
    expect(await launch(from("groq"))).toBeUndefined();
    expect(await launch(from("groq"), "--backend", "gateway")).toContain('Provider "gateway"');
  });

  it("what else the person has, when the rules forbid the gateway login, and a line says who is paid", async () => {
    const passedOver = (used: string) => [
      expect.stringContaining(`do not allow the saved Future AGI sign-in, so Omega uses ${used}`),
    ];
    signInToGateway();
    Object.assign(env, { GROQ_API_KEY: FAKE_KEY });
    for (const rules of [only("api-key"), from("groq")])
      for (const model of ["auto", "groq/llama-3.3-70b-versatile"]) {
        expect(await launch(rules, "--model", model)).toBeUndefined();
        expect(notices).toEqual(
          passedOver("the key in GROQ_API_KEY, and Groq bills each request."),
        );
      }
    env["OMEGA_CHAT_LIVE"] = "1";
    env["OMEGA_MODEL_BASE_URL"] = "http://user:hidden@models.example.test:8000/v1";
    for (const [key, used] of [
      [undefined, "the server at models.example.test:8000."],
      [FAKE_KEY, "the server at models.example.test:8000 with the key in OMEGA_MODEL_API_KEY."],
    ] as const) {
      env["OMEGA_MODEL_API_KEY"] = key;
      expect(await launch(from("groq"))).toBeUndefined();
      expect(notices).toEqual(passedOver(used));
    }
    env["OMEGA_MODEL_BASE_URL"] = "https://gateway.futureagi.com/v1"; // Future AGI again, by its address
    expect(await launch(from("groq"))).toContain('Provider "gateway" is not permitted');
    expect(notices).toEqual([]);
    for (const name of ["OMEGA_CHAT_LIVE", "OMEGA_MODEL_BASE_URL", "OMEGA_MODEL_API_KEY"])
      Reflect.deleteProperty(env, name);
    expect(await launch(from("deepseek"), "--model", "auto")).toContain('Provider "gateway"');
    expect(await launch(from("deepseek"), "--model", "openai/gpt-4o")).toContain(
      'Provider "gateway"',
    );
    expect(notices).toEqual([]);

    await save("openai", "apiKey");
    for (const rules of [only("api-key"), from("openai")]) {
      expect(await launch(rules)).toBeUndefined();
      expect(notices[0]).toEqual(passedOver("your saved OpenAI key, and OpenAI bills")[0]);
    }
    expect(await launch(from("groq"))).toContain("with --backend groq."); // the saved key is not permitted either
    expect(await launch(from("gateway"))).toBeUndefined();
    expect(await launch({ ...from("openai"), forceOrgId: "org-a" })).toContain(
      'requires organization "org-a"',
    );
    env["OMEGA_ORG_ID"] = "org-a";
    expect(await launch({ ...from("openai"), forceOrgId: "org-a" })).toBeUndefined();
  });

  it("a vendor whose key variable is not one of the well-known ones", async () => {
    env["MISTRAL_API_KEY"] = FAKE_KEY;
    expect(await launch(only("api-key"), "--backend", "mistral")).toBeUndefined();
    expect(await launch(only("oauth-browser"), "--backend", "mistral")).toContain('"api-key"');
  });

  it("nothing at all is refused before the start, as before", async () => {
    expect(await launch(only("api-key"))).toContain("none was specified");
    expect(await launch(only("api-key"), "--backend", "openai")).toContain("none was specified");
  });
});

describe("a sign-in the company forbids", () => {
  it.each([
    ["found by itself", []],
    ["named by --backend", ["--backend", "openai"]],
  ])("makes room for an allowed key, and says so once: %s", async (_how, args) => {
    await save("openai", "oauth");
    env["OPENAI_API_KEY"] = FAKE_KEY;
    expect(await launch(only("api-key"), ...args)).toBeUndefined();
    const said = notices.filter((line) => line.includes("do not allow the saved"));
    expect(said).toEqual([
      "The managed settings do not allow the saved OpenAI sign-in, so Omega uses the key in OPENAI_API_KEY, and OpenAI bills each request.",
    ]);
    // The key is no way round the other rules, and without a rule the sign-in stays.
    expect(await launch({ ...only("api-key"), ...from("anthropic") }, ...args)).toBeDefined();
    expect(await launch(only("gateway"), ...args)).toContain('"oauth-browser" is not allowed');
    expect(await launch({}, ...args)).toBeUndefined();
    expect(notices.join("\n")).not.toContain("do not allow the saved");
  });
});

describe("a provider of one's own", () => {
  beforeEach(() => {
    const corp = {
      id: "corp",
      label: "Corp",
      kind: "openai-compatible",
      baseUrl: "https://corp.example/v1",
      apiKeyEnv: "CORP_KEY",
      defaultModel: "corp-1",
      models: ["corp-1"],
    };
    writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [corp] }));
    env["CORP_KEY"] = FAKE_KEY;
  });

  it.each([
    ["saved in the config", []],
    ["named by --backend", ["--backend", "corp"]],
  ])("is held against the providers and the login methods: %s", async (_how, args) => {
    if (args.length === 0)
      writeFileSync(path.join(home, "config.json"), JSON.stringify({ chat: { backend: "corp" } }));
    expect(await launch(from("anthropic"), ...args)).toContain('Provider "corp"');
    expect(await launch(from("corp"), ...args)).toBeUndefined();
    expect(await launch(only("api-key"), ...args)).toBeUndefined();
    expect(await launch(only("custom"), ...args)).toBeUndefined();
    expect(await launch(only("oauth-browser"), ...args)).toContain('"api-key" is not allowed');
  });
});

describe("the gateway's one key", () => {
  it("does not vouch for the key of a vendor that is also there", async () => {
    Object.assign(env, GATEWAY, { GROQ_API_KEY: FAKE_KEY });
    for (const args of [
      ["--backend", "groq"],
      ["--model", "groq/llama-3.3-70b-versatile"],
    ]) {
      const refused = await launch(only("gateway"), ...args);
      expect(refused).toContain('"api-key" is not allowed');
      expect(refused).toContain("--backend gateway");
      expect(await launch(only("api-key"), ...args)).toBeUndefined();
    }
    expect(await launch(only("gateway"), "--backend", "gateway")).toBeUndefined();
  });

  it("answers for a vendor without a key", async () => {
    Object.assign(env, GATEWAY);
    const args = ["--backend", "openai", "--model", "gpt-4o"];
    expect(await launch(only("gateway"), ...args)).toBeUndefined();
    expect(await launch(only("api-key"), ...args)).toContain('"gateway" is not allowed');
  });

  it("gives way to a key of the provider's own that only core reads, also for the login method", async () => {
    Object.assign(env, GATEWAY, { CLOVA_API_KEY: FAKE_KEY });
    const args = ["--model", "clova/HCX-005"];
    expect(await launch(only("api-key"), ...args)).toBeUndefined();
    expect(await launch(only("gateway"), ...args)).toContain('"api-key" is not allowed');
    expect(await launch(from("clova"), ...args)).toBeUndefined();
    expect(await launch(from("future-agi"), ...args)).toContain('Provider "clova"');
  });

  it("answers for a typed provider where the list permits the gateway, as in 1.9.0", async () => {
    Object.assign(env, GATEWAY);
    const ways = [
      ["--model", "openai/gpt-5.5"],
      ["--backend", "openai", "--model", "gpt-5.5"],
    ];
    for (const args of ways) {
      for (const name of ["future-agi", "futureagi", "gateway"])
        expect(await launch(from(name), ...args), `${name} ${args[0]}`).toBeUndefined();
      expect(await launch(from("groq"), ...args)).toMatch(/Provider "(openai|gateway)" is not/u);
      expect(await launch(from("openai"), ...args)).toContain('Provider "gateway" is not');
    }
    env["OPENAI_API_KEY"] = FAKE_KEY; // OpenAI's own key is the one sent
    for (const args of ways)
      expect(await launch(from("future-agi"), ...args)).toContain('Provider "openai"');
    Reflect.deleteProperty(env, "OPENAI_API_KEY");
    await save("openai", "apiKey"); // and so is a saved one
    for (const args of ways)
      expect(await launch(from("future-agi"), ...args)).toContain('Provider "openai"');
  });
});
