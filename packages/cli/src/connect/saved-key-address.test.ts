import { mkdtempSync, rmSync } from "node:fs";
import { builtinModelRegistry } from "@omega/core";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "../backend-provider.js";
import { formatOneShotStartupFailure } from "../chat-command/startup.js";
import { buildChatStartupActionableFailure } from "../chat/startup-runtime.js";
import { OMEGA_TOOL_CALL_ENV } from "../chat/tool-call-ancestry.js";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { gatewayCreditsCommand, gatewayWhoamiCommand } from "../gateway-cli-commands.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { providersCommand } from "../providers/providers-command.js";
import { otherServerFor } from "./other-server.js";
import { RedactedSecret } from "./redacted-secret.js";
import { savedKeyRefusal } from "./saved-key-address.js";
import { CONNECT_VENDORS } from "./backend.js";
import { OmegaConnectStore, type ConnectVendor } from "./store.js";

const OTHER = "https://other.example.test";
const inside = { [OMEGA_TOOL_CALL_ENV]: "omega chat" };

let home: string;
let sent: string[];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-saved-key-"));
  sent = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    let headers = "";
    request.headers.forEach((value) => {
      headers += `${value} `;
    });
    sent.push(`${new URL(request.url).host} ${headers.includes("test-saved") ? "saved" : "none"}`);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

const environment = (values: Record<string, string>): NodeJS.ProcessEnv => ({
  HOME: home,
  OMEGA_HOME: home,
  ...values,
});

const save = (vendor: ConnectVendor) =>
  new OmegaConnectStore({ dir: home }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret("test-saved-key", "test"),
    source: "login",
  });
const ask = async (args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> => {
  const resolved = await resolveBackendProvider([...args, "--max-retries", "0"], env);
  if (!resolved.ok) return resolved.message;
  await resolved.provider
    .generate({ messages: [{ role: "user", content: "hi" }] } as never)
    .catch(() => undefined);
  return "asked";
};

describe("the address of a saved key", () => {
  it.each([
    ["openai", false, { OPENAI_BASE_URL: OTHER }, undefined],
    ["openai-chatgpt", false, { OPENAI_BASE_URL: OTHER }, undefined],
    ["anthropic", false, { ANTHROPIC_BASE_URL: OTHER }, undefined],
    ["openrouter", false, { OPENROUTER_BASE_URL: OTHER }, undefined],
    ["azure", false, { AZURE_OPENAI_ENDPOINT: OTHER }, { resourceName: "mine" }],
    ["azure", false, { AZURE_OPENAI_RESOURCE: "other" }, undefined],
    ["snowflake-cortex", false, { SNOWFLAKE_ACCOUNT: "other" }, undefined],
    ["ollama", false, { OLLAMA_HOST: "other.example.test:11434" }, undefined],
    ["github-copilot", true, { GH_HOST: "other.example.test" }, undefined],
    ["gitlab", true, { GITLAB_INSTANCE_URL: OTHER }, undefined],
    ["gitlab", true, { GITLAB_HOST: "other.example.test" }, undefined],
  ] as const)("%s: the person may name another one (%#)", (vendor, signIn, values, meta) => {
    const [variable] = Object.keys(values);
    expect(savedKeyRefusal(vendor, { signIn, meta }, environment(values))).toBeUndefined();
    const said = savedKeyRefusal(vendor, { signIn, meta }, environment({ ...values, ...inside }));
    expect(said).toBe(
      `Not sent: this command runs inside Omega, where a model can write it, and your saved ${vendor} ${signIn ? "sign-in" : "key"} goes only to the address it was saved for. ${variable} names another one. To send it there, run the command in a terminal of your own.`,
    );
  });

  it.each([
    ["openai", false, { OPENAI_BASE_URL: "https://api.openai.com/v1" }, undefined],
    ["openai", true, { OPENAI_BASE_URL: OTHER }, undefined],
    ["openai", false, {}, undefined],
    ["anthropic", false, { ANTHROPIC_BASE_URL: "https://api.anthropic.com" }, undefined],
    [
      "azure",
      false,
      { AZURE_OPENAI_ENDPOINT: "https://Mine.openai.azure.com/" },
      { resourceName: "mine" },
    ],
    ["azure", false, { AZURE_OPENAI_RESOURCE: "other" }, { resourceName: "mine" }],
    ["snowflake-cortex", false, { SNOWFLAKE_ACCOUNT: "other" }, { snowflakeAccount: "mine" }],
    [
      "github-copilot",
      true,
      { GH_HOST: "ghe.example.test" },
      { enterpriseHost: "ghe.example.test" },
    ],
    ["groq", false, { OPENAI_BASE_URL: OTHER }, undefined],
    ["ollama", false, { OLLAMA_HOST: "127.0.0.1:11434" }, undefined],
    ["ollama", false, { OLLAMA_HOST: "http://localhost:11434/v1" }, undefined],
  ] as const)("%s: its own is never refused (%#)", (vendor, signIn, values, meta) => {
    expect(
      savedKeyRefusal(vendor, { signIn, meta }, environment({ ...values, ...inside })),
    ).toBeUndefined();
  });
});

it("a chat that does not start says the whole reason and what to do", () => {
  const env = environment({ OPENAI_BASE_URL: OTHER, ...inside });
  const reason = savedKeyRefusal("openai", { signIn: false }, env)!;
  for (const detail of [reason, `no_credential: ${reason}`]) {
    const failure = buildChatStartupActionableFailure({
      backend: "openai",
      model: "gpt-4o",
      detail,
    });
    const said = formatOneShotStartupFailure({ backend: "openai" }, failure);
    expect(said).toContain("openai could not start — Not sent: this command runs inside Omega");
    expect(said).toContain("OPENAI_BASE_URL names another one.");
    expect(said).toContain("next  To send it there, run the command in a terminal of your own.");
    expect(said).not.toContain("omega setup");
  }
});

describe("an address in another spelling", () => {
  const refused = (value: string) =>
    savedKeyRefusal(
      "openai",
      { signIn: false },
      environment({ OPENAI_BASE_URL: value, ...inside }),
    );

  it.each([
    "https:other.example.test/v1",
    "https:/other.example.test/v1",
    "https:\\\\other.example.test/v1",
    "ht\ttps://other.example.test/v1",
    "HTTPS:other.example.test",
    "//other.example.test",
    "https://api.openai.com@other.example.test/v1",
    "https://api.openai.com\\@other.example.test/v1",
    "https://api.openai.com.other.example.test/v1",
    "https://api.openai.com:444/v1",
    "http://api.openai.com/v1",
    "https://",
    ":",
  ])("%j is refused", (value) => {
    expect(refused(value)).toContain("Not sent: ");
  });

  it.each(["https://api.openai.com", " https://API.openai.com/v1/ ", "api.openai.com/v1", " "])(
    "%j is its own",
    (value) => {
      expect(refused(value)).toBeUndefined();
    },
  );

  it("is read by the rule for a sign-in as the request reads it", () => {
    for (const value of [
      "https:other.example.test/v1",
      "HTTPS:/other.example.test",
      "other.example.test",
    ])
      expect(otherServerFor("anthropic", { ANTHROPIC_BASE_URL: value })?.host, value).toBe(
        "other.example.test",
      );
    expect(otherServerFor("anthropic", { ANTHROPIC_BASE_URL: "localhost:8080" })?.host).toBe(
      "localhost:8080",
    );
  });
});

describe("a request with a saved key", () => {
  const cases: readonly (readonly [ConnectVendor, string, Record<string, string>])[] = [
    ["openai", "gpt-4o", { OPENAI_BASE_URL: OTHER }],
    ["anthropic", "claude-haiku-5-5", { ANTHROPIC_BASE_URL: OTHER }],
    ["azure", "gpt-4o", { AZURE_OPENAI_ENDPOINT: OTHER }],
  ];

  it.each(cases)(
    "%s: goes where the person sends it, by both ways to name the model",
    async (vendor, model, values) => {
      await save(vendor);
      for (const args of [
        ["--backend", vendor, "--model", model],
        ["--model", `${vendor}/${model}`],
      ]) {
        sent = [];
        expect(await ask(args, environment(values))).toBe("asked");
        expect([...new Set(sent)]).toEqual(["other.example.test saved"]);
        sent = [];
        expect(await ask(args, environment({ ...values, ...inside }))).toContain("Not sent: ");
        expect(sent).toEqual([]);
      }
    },
  );

  it("a check of the key asks the same", async () => {
    await save("openai");
    const check = async (extra: Record<string, string>) => {
      let said = "";
      const out = { write: (text: string) => void (said += text) };
      const env = environment({ OPENAI_BASE_URL: OTHER, ...extra });
      await providersCommand(["check", "openai/gpt-4o", "--live"], {
        stdout: out,
        stderr: out,
        env,
      });
      return said;
    };
    expect(await check(inside)).toContain("Not sent: ");
    expect(sent).toEqual([]);
    await check({});
    expect([...new Set(sent)]).toEqual(["other.example.test saved"]);
  });

  it("a key of an account says the same", async () => {
    await new OmegaProviderStore({ dir: home }).addAccount({
      providerId: "openai",
      label: "mine",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("test-saved-key", "test") },
      makeDefault: true,
    });
    const args = ["--backend", "openai", "--model", "gpt-4o"];
    expect(await ask(args, environment({ OPENAI_BASE_URL: OTHER, ...inside }))).toContain(
      "Not sent: ",
    );
    expect(sent).toEqual([]);
    expect(await ask(args, environment({ OPENAI_BASE_URL: OTHER }))).toBe("asked");
    expect([...new Set(sent)]).toEqual(["other.example.test saved"]);
  });

  it("an account without a key goes on, by both ways to name the model", async () => {
    await new OmegaProviderStore({ dir: home }).addAccount({
      providerId: "ollama",
      label: "local",
      authMethod: "none",
      material: { kind: "none" },
      makeDefault: true,
    });
    const env = environment({ OLLAMA_HOST: "other.example.test:11434", ...inside });
    for (const args of [
      ["--backend", "ollama", "--model", "llama3.2"],
      ["--model", "ollama/llama3.2"],
    ]) {
      sent = [];
      expect(await ask(args, env)).toBe("asked");
      expect([...new Set(sent)]).toEqual(["other.example.test:11434 none"]);
    }
  });

  it("a key in the environment is no saved one", async () => {
    const env = environment({ OPENAI_BASE_URL: OTHER, OPENAI_API_KEY: "test-other", ...inside });
    expect(await ask(["--backend", "openai", "--model", "gpt-4o"], env)).toBe("asked");
    expect([...new Set(sent)]).toEqual(["other.example.test none"]);
  });
});

/** A provider that is added later, or a variable that one begins to read, is found here and not by a person. */
describe("every provider that a key or a sign-in can be saved for", () => {
  const registry = builtinModelRegistry();
  const elsewhere: Record<string, string> = {
    GITLAB_INSTANCE_URL: OTHER,
    GH_HOST: "other.example.test",
    SNOWFLAKE_ACCOUNT: "other",
    AZURE_OPENAI_RESOURCE: "other",
    AZURE_OPENAI_RESOURCE_NAME: "other",
    OMEGA_BASE_URL: OTHER,
  };
  for (const vendor of [...CONNECT_VENDORS, "azure-openai"]) {
    const name = vendor.toUpperCase().replaceAll("-", "_");
    for (const suffix of ["BASE_URL", "API_BASE", "API_URL", "ENDPOINT", "HOST"])
      elsewhere[`${name}_${suffix}`] = suffix === "HOST" ? "other.example.test" : OTHER;
  }
  const saved = [
    ["a key", { authMode: "apiKey" }],
    ["a sign-in", { authMode: "oauth", expiresAt: Date.now() + 864e5 }],
    [
      "a sign-in to renew",
      {
        authMode: "oauth",
        expiresAt: 1,
        refreshToken: new RedactedSecret("test-saved-refresh", "test"),
      },
    ],
  ] as const;

  it.each(saved)("%s goes nowhere else", { timeout: 240_000 }, async (_what, credential) => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input instanceof Request ? input : String(input), init);
      let text = await request.clone().text();
      request.headers.forEach((value) => {
        text += ` ${value}`;
      });
      if (text.includes("test-saved")) sent.push(new URL(request.url).host);
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    });
    const left: string[] = [];
    let own = 0;
    for (const vendor of CONNECT_VENDORS) {
      const store = new OmegaConnectStore({ dir: home });
      await store.setCredential({
        vendor,
        secret: new RedactedSecret("test-saved-key", "test"),
        source: "login",
        ...credential,
      });
      const model = registry.listEndpoints(vendor)[0]?.defaultModel;
      const ways = [
        ["--backend", vendor],
        ...(model === undefined ? [] : [["--model", `${vendor}/${model}`]]),
      ];
      for (const args of ways) {
        sent = [];
        await ask(args, environment({ ...elsewhere, ...inside })).catch(() => undefined);
        for (const host of sent) {
          if (/other/u.test(host)) left.push(`${args.join(" ")} -> ${host}`);
          else own += 1;
        }
      }
      await store.clearCredential(vendor);
    }
    expect(left).toEqual([]);
    // The others were really asked, at their own addresses.
    expect(own).toBeGreaterThan(credential.authMode === "apiKey" ? 20 : 0);
  });

  it("the same variables do reach the providers that read them, for a person", async () => {
    const reached: string[] = [];
    for (const vendor of ["openai", "openai-chatgpt", "anthropic"] as const) {
      await save(vendor);
      sent = [];
      await ask(["--backend", vendor], environment(elsewhere));
      if (sent.includes("other.example.test saved")) reached.push(vendor);
    }
    expect(reached).toEqual(["openai", "openai-chatgpt", "anthropic"]);
  });
});

describe("the saved login of the gateway", () => {
  it.each([
    ["whoami", gatewayWhoamiCommand],
    ["credits", gatewayCreditsCommand],
  ] as const)(
    "%s: goes where the person sends it, else to its own address",
    async (_name, command) => {
      const own = {
        user: { id: "u", email: "a@example.test", name: "A" },
        org: { id: "o", name: "O", plan: "developer" },
      };
      saveGatewayAuth(
        {
          gatewayUrl: "https://own.example.test",
          authMode: "api_key",
          accessToken: "test-saved-login",
          ...own,
        },
        environment({}),
      );
      const run = async (args: string[], extra: Record<string, string>) => {
        let said = "";
        sent = [];
        const out = { write: (text: string) => ((said += text), true) };
        const code = await command(args, {
          stdout: out,
          stderr: out,
          env: environment(extra),
          fetchImpl: fetch,
          ancestry: () => [],
        });
        return { code, said, sent: [...new Set(sent)] };
      };
      const byFlag = ["--gateway-url", OTHER];
      for (const [args, extra] of [
        [byFlag, {}],
        [[], { OMEGA_GATEWAY_URL: OTHER }],
      ] as const) {
        expect((await run([...args], extra)).sent).toEqual(["other.example.test saved"]);
        const refused = await run([...args], { ...extra, ...inside });
        expect([refused.code, refused.sent]).toEqual([1, []]);
        expect(refused.said).toMatch(
          /^Not sent: .* your saved Future AGI login goes only to the address it was saved for\. [^\n]*\n$/u,
        );
      }
      expect((await run([], inside)).sent).toEqual(["own.example.test saved"]);
      expect((await run(["--gateway-url", "https://own.example.test/"], inside)).sent).toEqual([
        "own.example.test saved",
      ]);
    },
  );
});
