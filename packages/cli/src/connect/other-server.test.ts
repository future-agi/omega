import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authCommand } from "../auth-command.js";
import { resolveBackendProvider } from "../backend-provider.js";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { signInElsewhereLine } from "../chat/saved-payer.js";
import { resolveLiveCredentialSnapshot } from "../chat/tui/live-credential-guard.js";
import { storedChatChoice } from "../chat/unnamed-model.js";
import { gatewayWhoamiCommand } from "../gateway-cli-commands.js";
import { inspectFastAuthStatus, tryRunStartupFastPath } from "../startup-fast-path.js";
import { otherServerFor } from "./other-server.js";
import { providerCredential } from "./provider-credential.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "./store.js";

/** A saved sign-in and a server that a variable names in place of the provider's own. No request leaves the test. */
describe("another server for a sign-in", () => {
  it("is any host but the provider's own, unless the sign-in was made for that server", () => {
    const at = (vendor: string, env: Record<string, string>, meta?: Record<string, string>) =>
      otherServerFor(vendor, env, meta)?.host;
    expect(at("anthropic", {})).toBeUndefined();
    for (const own of ["https://api.anthropic.com", "https://API.anthropic.com/v1/", " "])
      expect(at("anthropic", { ANTHROPIC_BASE_URL: own }), own).toBeUndefined();
    expect(at("anthropic", { ANTHROPIC_BASE_URL: "https://proxy.example/v1" })).toBe(
      "proxy.example",
    );
    expect(at("anthropic", { ANTHROPIC_BASE_URL: "http://127.0.0.1:4000" })).toBe("127.0.0.1:4000");
    expect(at("anthropic", { ANTHROPIC_BASE_URL: "https://api.anthropic.com.proxy.example" })).toBe(
      "api.anthropic.com.proxy.example",
    );
    expect(at("github-copilot", { GH_HOST: "ghe.example" })).toBe("ghe.example");
    expect(at("github-copilot", { GH_HOST: "github.com" })).toBeUndefined();
    expect(
      at("github-copilot", { GH_HOST: "ghe.example" }, { enterpriseHost: "ghe.example" }),
    ).toBeUndefined();
    expect(at("gitlab", { GITLAB_INSTANCE_URL: "https://gitlab.example" })).toBe("gitlab.example");
    expect(at("gitlab", { GITLAB_INSTANCE_URL: "https://gitlab.com" })).toBeUndefined();
    const made = { gitlabInstanceUrl: "https://gitlab.example" };
    expect(at("gitlab", { GITLAB_INSTANCE_URL: "https://gitlab.example" }, made)).toBeUndefined();
    expect(at("openai", { OPENAI_BASE_URL: "https://proxy.example" })).toBeUndefined();
  });
});

describe("a saved sign-in, a key in the environment and another server", () => {
  let home: string;
  let sent: string[];
  let said: string[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-other-server-"));
    sent = [];
    said = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input instanceof Request ? input : String(input), init);
      const token = request.headers.get("x-api-key") ?? request.headers.get("authorization") ?? "";
      sent.push(`${new URL(request.url).host} ${/test-[a-z-]+/u.exec(token)?.[0] ?? "none"}`);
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
    rmSync(home, { recursive: true, force: true });
  });
  const save = async (vendor: ConnectVendor, meta?: Record<string, string>): Promise<void> => {
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret("test-sign-in", "test"),
      source: "login",
      expiresAt: Date.now() + 864e5,
      ...(meta === undefined ? {} : { meta }),
    });
  };
  const environment = (values: Record<string, string>): NodeJS.ProcessEnv => ({
    HOME: home,
    OMEGA_HOME: home,
    ...values,
  });
  /** What each way to start sends, where, and the line about it. */
  const starts = async (vendor: string, model: string, env: NodeJS.ProcessEnv) => {
    const ways = [
      ["--backend", vendor, "--model", model],
      ["--model", `${vendor}/${model}`],
    ];
    const seen: string[][] = [];
    for (const args of ways) {
      sent.length = 0;
      said.length = 0;
      const resolved = await resolveBackendProvider([...args, "--max-retries", "0"], env);
      if (!resolved.ok) throw new Error(resolved.message);
      await resolved.provider
        .generate({ messages: [{ role: "user", content: "hi" }] } as never)
        .catch(() => undefined);
      seen.push([...new Set(sent), ...said]);
    }
    return seen;
  };
  /** What `omega auth status` says about Claude. */
  const authStatusLine = async (env: NodeJS.ProcessEnv): Promise<string> => {
    const text: string[] = [];
    const stdout = { write: (each: string) => text.push(each) > 0 };
    const locateClaudeCode = () => ({ ok: false, reason: "absent" });
    await authCommand(["status"], { stdout, stderr: stdout, env, locateClaudeCode } as never);
    const lines = text.join("").split("\n");
    return lines.find((each) => each.includes("anthropic:")) ?? "";
  };
  const PROXY = { ANTHROPIC_BASE_URL: "https://proxy.example/v1" };
  const CLAUDE = "claude-haiku-5-5";

  it("sends the key there, and never the sign-in, by every way to name Claude", async () => {
    await save("anthropic");
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      const env = environment({ ...PROXY, [key]: "test-key" });
      for (const seen of await starts("anthropic", CLAUDE, env))
        expect(seen, key).toEqual(["proxy.example test-key"]);
      // Every place that tells which credential is used says the same.
      const status = inspectFastAuthStatus(env).vendors.find(
        ({ vendor }) => vendor === "anthropic",
      );
      expect(status).toMatchObject({ authMode: "apiKey", source: "env", envVar: key });
      expect(await resolveLiveCredentialSnapshot("anthropic", env)).toMatchObject({
        source: "env",
      });
      expect(await storedChatChoice([], env)).toMatchObject({ credential: { envVar: key } });
    }
  });

  it("sends the sign-in there without a key, as before, and says who gets it", async () => {
    await save("anthropic");
    const line =
      "omega: Your saved Claude sign-in goes to proxy.example, the server in ANTHROPIC_BASE_URL. To send a key there instead, set ANTHROPIC_API_KEY.\n";
    writeFileSync(path.join(home, "anthropic.key"), "test-file-key", { mode: 0o600 });
    const env = environment(PROXY);
    for (const seen of await starts("anthropic", CLAUDE, env))
      expect(seen).toEqual(["proxy.example test-sign-in", line]);
    expect(await storedChatChoice([], env)).toMatchObject({ credential: "sign-in" });
    expect(await resolveLiveCredentialSnapshot("anthropic", env)).toMatchObject({
      source: "store",
    });
  });

  it("keeps the sign-in when the person said no to the key, and says how to send one all the same", async () => {
    await save("anthropic");
    const env = environment({ ...PROXY, ANTHROPIC_API_KEY: "test-key" });
    const memory = { envKeys: [], refusedEnvKeys: ["ANTHROPIC_API_KEY"] };
    writeFileSync(path.join(home, "chat-model-choice.json"), JSON.stringify(memory));
    const line =
      "omega: Your saved Claude sign-in goes to proxy.example, the server in ANTHROPIC_BASE_URL. You said no to the key in ANTHROPIC_API_KEY. To send a key there instead: omega login anthropic --api-key.\n";
    for (const seen of await starts("anthropic", CLAUDE, env))
      expect(seen).toEqual(["proxy.example test-sign-in", line]);
    expect(await storedChatChoice([], env)).toMatchObject({ credential: "sign-in" });
    expect(await resolveLiveCredentialSnapshot("anthropic", env)).toMatchObject({
      source: "store",
    });
    const status = await authStatusLine(env);
    expect(status).toContain("anthropic: oauth (login)");
    expect(status).not.toContain("ANTHROPIC_API_KEY");
  });

  it("names the key where a command says which credential is in use", async () => {
    await save("anthropic");
    const env = environment({ ...PROXY, ANTHROPIC_API_KEY: "test-key" });
    const said: string[] = [];
    const stdout = { write: (text: string) => said.push(text) > 0 };
    await gatewayWhoamiCommand([], { stdout, stderr: stdout, env } as never);
    expect(said.join("")).toContain("anthropic (env ANTHROPIC_API_KEY)");
    const line = await authStatusLine(env);
    expect(line).toContain("apiKey (env ANTHROPIC_API_KEY)");
    expect(line).not.toMatch(/expires|test-sign/u);
  });

  it("keeps the sign-in for Anthropic itself, also beside a key, and says nothing", async () => {
    await save("anthropic");
    for (const address of [{}, { ANTHROPIC_BASE_URL: "https://api.anthropic.com" }]) {
      const env = environment({ ...address, ANTHROPIC_API_KEY: "test-key" });
      for (const seen of await starts("anthropic", CLAUDE, env))
        expect(seen).toEqual(["api.anthropic.com test-sign-in"]);
      expect(await storedChatChoice([], env)).toMatchObject({ credential: "sign-in" });
    }
  });

  it("keeps the sign-in when the managed settings allow only sign-ins, and names no key as a way out", async () => {
    await save("anthropic");
    const file = path.join(home, "rules.json");
    const rules = (auth: object): void => {
      writeFileSync(file, JSON.stringify({ auth }));
      setManagedSettingsSystemPathForTests(file);
    };
    const env = environment({ ...PROXY, ANTHROPIC_API_KEY: "test-key" });
    const line =
      "omega: Your saved Claude sign-in goes to proxy.example, the server in ANTHROPIC_BASE_URL.\n";
    for (const auth of [
      { allowedLoginMethods: ["oauth-browser"] },
      { forceLoginMethod: "oauth-browser" },
    ]) {
      rules(auth);
      for (const seen of await starts("anthropic", CLAUDE, env))
        expect(seen).toEqual(["proxy.example test-sign-in", line]);
      expect(await storedChatChoice([], env)).toMatchObject({ credential: "sign-in" });
      expect(await resolveLiveCredentialSnapshot("anthropic", env)).toMatchObject({
        source: "store",
      });
      expect(await authStatusLine(env)).toContain("anthropic: oauth (login)");
      expect(tryRunStartupFastPath(["auth", "status"], { env } as never)).toEqual({
        handled: false,
      });
    }
    // A list that permits keys lets the key go, and one without the provider refuses both.
    rules({ allowedLoginMethods: ["oauth-browser", "api-key"] });
    for (const seen of await starts("anthropic", CLAUDE, env))
      expect(seen).toEqual(["proxy.example test-key"]);
    rules({ allowedLoginMethods: ["oauth-browser"], allowedProviders: ["groq"] });
    const args = ["--backend", "anthropic", "--model", CLAUDE];
    expect(await resolveBackendProvider(args, env)).toMatchObject({ ok: false });
  });

  it.each([
    [
      "github-copilot",
      "gpt-4o",
      { GH_HOST: "ghe.example" },
      "GITHUB_TOKEN",
      { enterpriseHost: "ghe.example" },
    ],
    [
      "gitlab",
      "duo-chat",
      { GITLAB_INSTANCE_URL: "https://gitlab.example" },
      "GITLAB_TOKEN",
      { gitlabInstanceUrl: "https://gitlab.example" },
    ],
  ] as const)("goes by the same rule for %s", async (vendor, model, address, key, made) => {
    await save(vendor);
    const args = ["--backend", vendor, "--model", model];
    // By every way to name the provider the key goes to the server that would have got the sign-in.
    const host = vendor === "gitlab" ? "gitlab.example" : "copilot-api.ghe.example";
    const both = await starts(vendor, model, environment({ ...address, [key]: "test-key" }));
    for (const seen of both) expect(seen).toEqual([`${host} test-key`]);
    const used = async (values: Record<string, string>) => {
      const resolved = await resolveBackendProvider(args, environment(values));
      if (!resolved.ok) throw new Error(resolved.message);
      return {
        mode: providerCredential(resolved.provider)?.authMode,
        line: signInElsewhereLine(resolved.provider, environment(values)),
      };
    };
    expect(await used({ ...address, [key]: "test-key" })).toEqual({
      mode: "apiKey",
      line: undefined,
    });
    const alone = await used(address);
    expect(alone.mode).toBe("oauth");
    expect(alone.line).toContain(
      `the server in ${Object.keys(address)[0]}. To send a key there instead, set ${key}.`,
    );
    expect(await used({ [key]: "test-key" })).toEqual({ mode: "oauth", line: undefined });
    await save(vendor, made);
    expect(await used({ ...address, [key]: "test-key" })).toEqual({
      mode: "oauth",
      line: undefined,
    });
  });
});
