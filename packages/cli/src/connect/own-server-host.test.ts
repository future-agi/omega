// The question which provider goes on, and the sentence after one that did not answer, name the server that reads the
// messages. Here the chat's own providers are built and asked, with a stand-in for fetch: what a sentence names is the
// host that got the message.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "../backend-provider.js";
import { accessChoices } from "../chat/ended-access.js";
import { noAnswerFrom, ownServerName } from "../chat/own-server.js";
import { ownServerHost } from "./own-server-host.js";
import { RedactedSecret } from "./redacted-secret.js";
import { type ConnectCredential, type ConnectVendor, OmegaConnectStore } from "./store.js";
import { CONNECT_VENDORS } from "./vendor-metadata.js";

const MESSAGE = "where does this message go";
/** Every variable that names an address for one of the providers, each with a host of its own. */
const EVERYWHERE = {
  OPENAI_BASE_URL: "https://openai.example.test/v1",
  ANTHROPIC_BASE_URL: "https://anthropic.example.test",
  OPENROUTER_BASE_URL: "https://openrouter.example.test/api/v1",
  OLLAMA_HOST: "ollama.example.test:11434",
  AZURE_OPENAI_ENDPOINT: "https://azure.example.test",
  AZURE_OPENAI_RESOURCE: "example-test",
  SNOWFLAKE_ACCOUNT: "example-test",
  GH_HOST: "github.example.test",
  GITLAB_HOST: "gitlab.example.test",
  GITLAB_INSTANCE_URL: "https://instance.example.test",
  DEEPSEEK_BASE_URL: "https://deepseek.example.test",
  GROQ_BASE_URL: "https://groq.example.test",
  MISTRAL_BASE_URL: "https://mistral.example.test",
  LMSTUDIO_HOST: "lmstudio.example.test",
};

let home: string;
let asked: string[];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-server-"));
  asked = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    if ((await request.clone().text()).includes(MESSAGE)) asked.push(new URL(request.url).host);
    // GitLab and GitHub first give a key for a while.
    if (/direct_access$|copilot_internal/u.test(request.url))
      return Response.json({ token: "test-short", headers: {}, expires_at: Date.now() });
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
const save = (vendor: ConnectVendor, more: Partial<ConnectCredential> = {}) =>
  new OmegaConnectStore({ dir: home }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret("test-saved-key", "test"),
    source: "login",
    ...more,
  });
const signIn = { authMode: "oauth", expiresAt: Date.UTC(2099, 0) } as const;

/** Asks `vendor` as a chat does: the hosts that got the message, and the name of the server in a sentence. */
async function ask(vendor: string, env: NodeJS.ProcessEnv) {
  const built = await resolveBackendProvider(["--backend", vendor, "--max-retries", "0"], env);
  if (!built.ok) return { problem: built.message };
  await built.provider
    .generate({ messages: [{ role: "user", content: MESSAGE }] } as never)
    .catch(() => undefined);
  return { hosts: [...new Set(asked)], named: ownServerName(vendor, built.provider, env) };
}

describe("the server that the chat names", () => {
  it.each([
    ["openai", { OPENAI_BASE_URL: "https://llm.example.test/v1" }, "llm.example.test", "it"],
    ["openai", { OPENAI_BASE_URL: "https://api.openai.com/v1" }, "api.openai.com", undefined],
    ["anthropic", { ANTHROPIC_BASE_URL: "http://127.0.0.1:8080" }, "127.0.0.1:8080", "it"],
    [
      "openrouter",
      { OPENROUTER_BASE_URL: "https://llm.example.test/v1" },
      "openrouter.ai",
      undefined,
    ],
    ["ollama", { OLLAMA_HOST: "box.example.test:11434" }, "box.example.test:11434", "it"],
    ["ollama", { OLLAMA_HOST: "127.0.0.1:11434" }, "127.0.0.1:11434", undefined],
    ["azure", { AZURE_OPENAI_ENDPOINT: "https://llm.example.test" }, "llm.example.test", "it"],
    ["azure", { AZURE_OPENAI_RESOURCE: "shop" }, "shop.openai.azure.com", undefined],
    ["azure", { AZURE_OPENAI_RESOURCE_NAME: "shop" }, "shop.openai.azure.com", undefined],
    ["snowflake-cortex", { SNOWFLAKE_ACCOUNT: "shop" }, "shop.snowflakecomputing.com", undefined],
    [
      "gitlab",
      { GITLAB_INSTANCE_URL: "https://gitlab.example.test" },
      "cloud.gitlab.com",
      undefined,
    ],
    ["gitlab", { GITLAB_HOST: "gitlab.example.test" }, "cloud.gitlab.com", undefined],
    ["github-copilot", { GH_HOST: "git hub/x y" }, "api.githubcopilot.com", undefined],
  ] as const)("%s with %o: the message goes to %s", async (vendor, values, host, named) => {
    await save(vendor);
    const env = environment(values);
    expect(await ask(vendor, env)).toEqual({
      hosts: [host],
      named: named === undefined ? undefined : host,
    });
    expect(ownServerHost(vendor, false, env)).toBe(named === undefined ? undefined : host);
  });

  it("is the company's own GitHub, and the one that a sign-in was made for goes first", async () => {
    await save("github-copilot", signIn);
    const env = environment({ GH_HOST: "one.example.test" });
    expect(await ask("github-copilot", env)).toEqual({
      hosts: ["copilot-api.one.example.test"],
      named: "one.example.test",
    });
    asked = [];
    await save("github-copilot", { ...signIn, meta: { enterpriseHost: "two.example.test" } });
    expect(await ask("github-copilot", env)).toEqual({
      hosts: ["copilot-api.two.example.test"],
      named: "two.example.test",
    });
    expect(offered("github-copilot", env)).toContain("Go on with your server two.example.test (");
  });

  it("got the message, for every provider and with every variable set", async () => {
    const env = environment(EVERYWHERE);
    const wrong: string[] = [];
    const tried: string[] = [];
    for (const vendor of CONNECT_VENDORS) {
      asked = [];
      await save(vendor);
      const { hosts, named } = await ask(vendor, env);
      if (hosts?.length !== 1) continue;
      tried.push(vendor);
      const [host] = hosts;
      const isRight =
        named === undefined
          ? !host!.endsWith("example.test")
          : host === named || host!.endsWith(`.${named}`);
      if (!isRight) wrong.push(`${vendor}: names ${named}, the message went to ${host}`);
    }
    expect(wrong).toEqual([]);
    expect(tried).toEqual(
      expect.arrayContaining(["openai", "anthropic", "openrouter", "ollama", "azure"]),
    );
    expect(tried).toEqual(
      expect.arrayContaining(["snowflake-cortex", "github-copilot", "gitlab", "groq", "deepseek"]),
    );
  }, 60_000);
});

/** What the question offers when another provider does not answer. */
function offered(vendor: string, env: NodeJS.ProcessEnv): string {
  const ended = { vendor: "google", why: "no answer", sentence: "", short: "" } as const;
  const listed = [{ vendor, defaultModel: "a-model", configured: true }];
  return accessChoices(ended, undefined, listed, env)
    .map(({ label }) => label)
    .join("\n");
}

it("says so in the question and in the sentence", async () => {
  const env = environment({
    OPENROUTER_API_KEY: "test-key",
    OPENROUTER_BASE_URL: EVERYWHERE.OPENROUTER_BASE_URL,
  });
  expect(offered("openrouter", env)).toContain(
    "Go on with OpenRouter (a-model), each request charged to the key in OPENROUTER_API_KEY",
  );
  const built = await resolveBackendProvider(["--backend", "openrouter"], env);
  const provider = built.ok ? built.provider : undefined;
  const failed = new Error("Model provider a-model failed: 503 Service Unavailable");
  const name = ownServerName("openrouter", provider, env);
  expect(noAnswerFrom(failed, "openrouter", name)?.sentence).toBe(
    "OpenRouter does not answer (HTTP 503).",
  );
});
