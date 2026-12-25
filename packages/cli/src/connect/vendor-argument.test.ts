import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand, type AuthCommandIo } from "../auth-command.js";
import { hasExplicitLoginProviderFlag, multiProviderLoginCommand } from "../auth/index.js";
import { loadAuthKeyring } from "../auth/keyring.js";
import { gatewayLoginCommand, shouldRouteToGatewayLogin } from "../gateway-cli-commands.js";
import { OmegaConnectStore } from "./store.js";
import { knownVendorTokens, loginTarget, resolveVendorArgument, twoVendorsRefusal, vendorForEverydayName, withVendorIds } from "./vendor-argument.js";

function capture(): { stdout: { write(v: string): boolean }; text: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => (buf.push(v), true) }, text: () => buf.join("") };
}

const REAL_KEY = "sk-ant-api03-REALkeythatmustsurvive";

describe("resolveVendorArgument", () => {
  it("reports 'none' when no vendor is named, so the documented default still applies", () => {
    expect(resolveVendorArgument([])).toEqual({ kind: "none" });
    expect(resolveVendorArgument(["--api-key"])).toEqual({ kind: "none" });
    expect(resolveVendorArgument(["--oauth", "--reuse"])).toEqual({ kind: "none" });
  });

  it("resolves every documented vendor id and alias, as a positional and as a flag", () => {
    for (const token of knownVendorTokens()) {
      expect(resolveVendorArgument([token]).kind, `positional ${token}`).toBe("vendor");
      expect(resolveVendorArgument([`--${token}`]).kind, `flag --${token}`).toBe("vendor");
    }
  });

  it("reports an unrecognised token in vendor position as UNKNOWN, never as the default", () => {
    expect(resolveVendorArgument(["invalid-vendor", "--api-key", "--key", "x"])).toEqual({
      kind: "unknown",
      token: "invalid-vendor"
    });
    expect(resolveVendorArgument(["anthropc"])).toEqual({ kind: "unknown", token: "anthropc" });
  });

  it("never reads the VALUE of a value-taking flag as a vendor", () => {
    // A pasted key that happens to spell an alias must not select that alias.
    expect(resolveVendorArgument(["--api-key", "--key", "claude"])).toEqual({ kind: "none" });
    expect(resolveVendorArgument(["--key", "gemini-secret", "--api-key"])).toEqual({ kind: "none" });
    // …but an explicit vendor alongside such a key still resolves.
    expect(resolveVendorArgument(["openai", "--api-key", "--key", "claude"])).toEqual({
      kind: "vendor",
      vendor: "openai"
    });
  });
});

describe("credential commands refuse an unknown vendor before writing (OMEGA-QA-033)", () => {
  let home: string;
  let storeFile: string;

  const io = (extra: Partial<AuthCommandIo> = {}): AuthCommandIo => ({
    stdout: capture().stdout,
    env: {} as NodeJS.ProcessEnv,
    store: new OmegaConnectStore({ dir: home }),
    isTty: false,
    ...extra
  });

  const storeDigest = (): string => createHash("sha256").update(readFileSync(storeFile)).digest("hex");

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-vendor-arg-"));
    storeFile = path.join(home, "connect.json");
    // Seed a real credential; every case below must leave it byte-identical.
    const code = await authCommand(["login", "--anthropic", "--api-key", "--key", REAL_KEY], io());
    expect(code).toBe(0);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("`omega login invalid-vendor --api-key --key X` exits non-zero and leaves the store byte-identical", async () => {
    const before = storeDigest();
    const out = capture();
    const code = await loginCommand(["invalid-vendor", "--api-key", "--key", "qa-invalid"], {
      ...io(),
      stdout: out.stdout
    });

    expect(code).not.toBe(0);
    // "invalid-vendor" is near no vendor, so it is not shown.
    expect(out.text()).toContain("Unsupported vendor: the vendor name given (not shown)");
    expect(out.text()).not.toContain("invalid-vendor");
    expect(out.text()).not.toContain("Stored anthropic API key");
    // The refusal must name what IS supported, so the operator can fix the typo from the message.
    for (const vendor of ["anthropic", "openai", "google"]) {
      expect(out.text()).toContain(vendor);
    }
    expect(storeDigest()).toBe(before);
    const config = await new OmegaConnectStore({ dir: home }).load();
    expect(config.credentials.anthropic?.secret.reveal()).toBe(REAL_KEY);
  });

  it("`omega auth login invalid-vendor …` is refused on the same terms", async () => {
    const before = storeDigest();
    const out = capture();
    const code = await authCommand(["login", "anthropc", "--api-key", "--key", "qa-invalid"], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).not.toBe(0);
    expect(out.text()).toContain("Unsupported vendor 'anthropc'");
    expect(storeDigest()).toBe(before);
  });

  it("`omega auth logout invalid-vendor` refuses instead of clearing the default vendor", async () => {
    const before = storeDigest();
    const out = capture();
    const code = await authCommand(["logout", "invalid-vendor"], { ...io(), stdout: out.stdout });
    expect(code).not.toBe(0);
    expect(out.text()).toContain("Unsupported vendor: the vendor name given (not shown)");
    expect(storeDigest()).toBe(before);
  });

  it.each([
    ["gpt-4o", "omega login openai"],
    ["claude-sonnet-4-5", "omega login anthropic"],
    ["gemini-3-pro", "omega login google"],
    ["status", "omega auth status"],
    ["sk-ant-api03-0123456789abcdef", "omega login anthropic"]
  ])("`omega login %s` still exits 2, names the command that was meant, and does not repeat the word", async (word, command) => {
    const out = capture();
    expect(await loginCommand([word], { ...io(), stdout: out.stdout })).toBe(2);
    const lines = out.text().split("\n");
    expect(lines[0]).toContain("Unsupported vendor");
    expect(lines[1]).toContain(command);
    expect(out.text()).not.toContain(word === "status" ? "'status'" : `'${word}'`);
  });

  it("a key that spells a vendor alias does not silently re-target the write", async () => {
    // `--key claude-…` names no vendor; the command still uses the documented anthropic default.
    const out = capture();
    const code = await loginCommand(["--api-key", "--key", "claude-not-a-vendor-selector"], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Stored anthropic API key");
  });

  it("the supported vendors still write normally (the guard is not a blanket refusal)", async () => {
    const out = capture();
    const code = await loginCommand(["openai", "--api-key", "--key", "sk-openai-test-1234"], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).toBe(0);
    const config = await new OmegaConnectStore({ dir: home }).load();
    expect(config.credentials.openai?.secret.reveal()).toBe("sk-openai-test-1234");
    // …and the pre-existing anthropic credential is untouched.
    expect(config.credentials.anthropic?.secret.reveal()).toBe(REAL_KEY);
  });
});

describe("names people type for a provider at omega login", () => {
  let home: string;
  const io = (extra: Partial<AuthCommandIo> = {}): AuthCommandIo => ({
    stdout: capture().stdout,
    env: { OMEGA_HOME: home, HOME: home } as NodeJS.ProcessEnv,
    store: new OmegaConnectStore({ dir: home }),
    isTty: false,
    ...extra
  });
  /** A ChatGPT sign-in with a device code that is answered at once. It opens no local port, so this file runs beside every other one. */
  const signIn = (out: ReturnType<typeof capture>, asked: string[]): Partial<AuthCommandIo> => ({
    stdout: out.stdout,
    sleep: async () => undefined,
    fetch: (async (input) => {
      asked.push(String(input));
      return Response.json({
        device_auth_id: "device", user_code: "AAAA-BBBB", interval: "1", authorization_code: "code", code_verifier: "verifier",
        access_token: "account-access", refresh_token: "account-refresh", expires_in: 3600
      });
    }) as typeof fetch
  });

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-everyday-names-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("finds the provider behind each everyday name, in any letter case, and never shadows an id or alias", () => {
    for (const [name, vendor] of [
      ["gemini-cli", "google"], ["X.ai", "xai"], ["z.ai", "zai"], ["moonshotai", "moonshot"], ["snowflake", "snowflake-cortex"],
      ["open-router", "openrouter"], ["hugging-face", "huggingface"], ["vertexai", "vertex"], ["mistralai", "mistral"], ["gitlab-duo", "gitlab"]
    ] as const) {
      expect(withVendorIds([name, "--key", name]), name).toEqual([vendor, "--key", name]);
      expect(withVendorIds([`--${name}`]), name).toEqual([`--${vendor}`]);
      expect(withVendorIds([`--vendor=${name}`]), name).toEqual(["--vendor", vendor]);
      expect(withVendorIds(["--vendor", name]), name).toEqual(["--vendor", vendor]);
    }
    for (const token of knownVendorTokens()) expect(vendorForEverydayName(token), token).toBeUndefined();
  });

  it("a configured sign-in with such a name still wins", () => {
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({ version: 1, providers: { chatgpt: { label: "Our own", oauth: { authorizeUrl: "https://sso.example.com/a", tokenUrl: "https://sso.example.com/t", clientId: "c" } } } }),
      { mode: 0o600 }
    );
    expect(withVendorIds(["chatgpt"], { OMEGA_HOME: home } as NodeJS.ProcessEnv)).toEqual(["chatgpt"]);
  });

  it("only a subscription name without a method means the account sign-in", () => {
    for (const [args, ids] of [[["chatgpt"], ["openai"]], [["--ChatGPT"], ["--openai"]], [["claude-max"], ["anthropic"]], [["chatgpt", "--device"], ["openai", "--device"]]]) {
      expect(withVendorIds(args!), args!.join(" ")).toEqual([...ids!, "--oauth"]);
    }
    for (const args of [["openai"], ["gpt"], ["codex"], ["claude"], ["openai", "--key", "chatgpt"], ["vertex"], []]) {
      expect(withVendorIds(args), args.join(" ")).toEqual(args);
    }
    for (const way of [["--api-key"], ["--key", "k"], ["--reuse"], ["--key-stdin"]]) expect(withVendorIds(["chatgpt", ...way])).toEqual(["openai", ...way]);
  });

  it("omega login chatgpt and omega auth login chatgpt sign in with the ChatGPT account", async () => {
    for (const run of [
      (extra: Partial<AuthCommandIo>) => loginCommand(["chatgpt", "--device", "--accept-subscription-terms"], io(extra)),
      (extra: Partial<AuthCommandIo>) => loginCommand(["--chatgpt", "--device", "--accept-subscription-terms"], io(extra)),
      (extra: Partial<AuthCommandIo>) => authCommand(["login", "chatgpt", "--device", "--accept-subscription-terms"], io(extra))
    ]) {
      const out = capture();
      const asked: string[] = [];
      expect(await run(signIn(out, asked)), out.text()).toBe(0);
      expect(asked[0]).toContain("https://auth.openai.com/");
      expect((await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.authMode).toBe("oauth");
      await new OmegaConnectStore({ dir: home }).clearCredential("openai");
    }
  });

  it("omega login chatgpt with no flag asks for the subscription terms, never for an API key", async () => {
    for (const name of ["chatgpt", "--chatgpt", "claude-max"]) {
      const out = capture();
      const questions: string[] = [];
      const prompt = async (question: string): Promise<string> => (questions.push(question), "n");
      expect(await loginCommand([name], io({ stdout: out.stdout, prompt, fetch: async () => Promise.reject(new Error("no request yet")) })), name).toBe(1);
      expect(questions, name).toHaveLength(1);
      expect(questions[0], name).toMatch(/subscription/iu);
      expect(questions[0], name).not.toContain("API key (input hidden)");
    }
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials).toEqual({});
  });

  it("the omega login menu takes an everyday name at each of its questions", async () => {
    for (const [answers, question] of [
      [["mistralai"], "Paste your mistral API key"],
      [["5", "z.ai"], "Paste your zai API key"],
      [["4", "chatgpt"], "ChatGPT"]
    ] as const) {
      const questions: string[] = [];
      const left: string[] = [...answers];
      const prompt = async (asked: string): Promise<string> => (questions.push(asked), left.shift() ?? "");
      expect(await loginCommand([], io({ prompt })), answers.join(" ")).toBe(1);
      expect(questions.join("\n"), answers.join(" ")).toContain(question);
    }
  });

  it("omega login chatgpt --key stores an API key, as the flag says", async () => {
    expect(await loginCommand(["chatgpt", "--key", "placeholder-openai-value"], io())).toBe(0);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.authMode).toBe("apiKey");
  });

  it("omega auth logout chatgpt never removes an API key stored for openai", async () => {
    expect(await loginCommand(["openai", "--key", "placeholder-openai-value"], io())).toBe(0);
    expect(await authCommand(["logout", "chatgpt"], io())).toBe(2);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.authMode).toBe("apiKey");
  });

  it("omega login --vendor=<name> and --vendor <name> name the vendor", async () => {
    for (const [args, vendor] of [[["--vendor=groq"], "groq"], [["--vendor", "gemini"], "google"]] as const) {
      expect(await loginCommand([...args, "--key", "placeholder-value"], io()), args.join(" ")).toBe(0);
      expect((await new OmegaConnectStore({ dir: home }).load()).credentials[vendor]?.authMode).toBe("apiKey");
    }
    const err = capture();
    expect(await loginCommand(["--vendor=nosuch", "--key", "placeholder-value"], io({ stderr: err.stdout }))).toBe(2);
    expect(err.text()).toContain("the --vendor name given (not shown)");
  });

  it("omega login says where a provider's key goes, and how to reach the gateway, when it refuses", async () => {
    const run = async (args: readonly string[]): Promise<string> => {
      const err = capture();
      const fetch = async () => Promise.reject(new Error("no request may be sent"));
      expect(await loginCommand(args, io({ stderr: err.stdout, fetch })), args.join(" ")).toBe(2);
      return err.text();
    };
    const misplaced = await run(["--api-key", "placeholder-value", "openai"]);
    expect(misplaced).toBe("A provider's API key goes behind --key: `omega login <provider> --key <key>`. Nothing was sent or stored.\n");
    const mistyped = await run(["--yes", "chatgtp", "--api-key", "placeholder-value"]);
    expect(mistyped).toContain("Unsupported vendor 'chatgtp'.");
    expect(mistyped).toContain("Closest: openai.");
    expect(mistyped).toContain("To sign in to the Future AGI AI Gateway, leave the name out.");
  });

  it("omega login reads the word behind --api-key as the gateway's key, except when it is a provider's name", () => {
    expect(loginTarget(["--api-key", "openai"], {})).toBe("vendor");
    expect(loginTarget(["--api-key", "placeholder-value"], {})).toBeUndefined();
  });

  it("omega login refuses a --vendor that is not the vendor named beside it, and stores nothing", async () => {
    const run = async (args: readonly string[]): Promise<{ readonly code: number; readonly err: string }> => {
      const err = capture();
      const code = await loginCommand([...args, "--key", "placeholder-value"], io({ stderr: err.stdout }));
      return { code, err: err.text() };
    };
    for (const args of [["openai", "--vendor=groq"], ["--openai", "--vendor", "groq"], ["--vendor=groq", "openai"]]) {
      expect(await run(args), args.join(" ")).toEqual({ code: 2, err: "Two vendors are named, openai and groq. Name one. Nothing was written.\n" });
    }
    const unknown = await run(["openai", "--vendor=nosuch"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("the --vendor name given (not shown)");
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials).toEqual({});
    expect((await run(["gpt", "--vendor=openai"])).code).toBe(0);
  });

  it("omega login --vendor refuses another provider, or a mistyped one, also behind the key", async () => {
    const run = async (args: readonly string[]): Promise<{ readonly code: number; readonly err: string }> => {
      const err = capture();
      return { code: await loginCommand(args, io({ stderr: err.stdout })), err: err.text() };
    };
    const key = "placeholder-value";
    for (const args of [
      ["--vendor=openai", "--api-key", key, "groq"],
      ["--vendor", "openai", "--api-key", key, "--groq"],
      ["--vendor=openai", "gpt", "--key", key, "groq"],
      ["--vendor=openai", "--vendor=groq", "--key", key],
    ]) {
      expect(await run(args), args.join(" ")).toMatchObject({ code: 2, err: expect.stringContaining("Two vendors are named, groq and openai.") });
    }
    const mistyped = await run(["--vendor=openai", "--api-key", key, "groqq"]);
    expect(mistyped).toMatchObject({ code: 2, err: expect.stringContaining("Unsupported vendor 'groqq'.") });
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials).toEqual({});
    // Another word for the same provider, the value of a flag, and a key that looks like a mistyped name are no second name.
    expect(twoVendorsRefusal(["--vendor", "openai", "--key", key, "gpt", "--org", "groq"], {})).toBeUndefined();
    expect(twoVendorsRefusal(["--vendor", "openai", "--api-key", "groqq"], {})).toBeUndefined();
    expect((await run(["--vendor=openai", "--key", key])).code).toBe(0);
    expect(Object.keys((await new OmegaConnectStore({ dir: home }).load()).credentials)).toEqual(["openai"]);
  });

  /** `omega login <args>` with the command that the program picks for these words (cli-fast-dispatch.ts). */
  const omegaLogin = async (args: readonly string[]) => {
    const [out, err] = [capture(), capture()];
    const sent: string[] = [];
    const fetchImpl = (async (input) => (sent.push(new URL(String(input)).host), new Response("", { status: 401 }))) as typeof fetch;
    const own = { stdout: out.stdout, stderr: err.stdout, env: { OMEGA_HOME: home, HOME: home } as NodeJS.ProcessEnv, isTty: false, fetchImpl };
    const code = hasExplicitLoginProviderFlag(args)
      ? await multiProviderLoginCommand(args, own)
      : shouldRouteToGatewayLogin(args, own.env)
        ? await gatewayLoginCommand(args, own)
        : await loginCommand(args, io({ stdout: out.stdout, stderr: err.stdout, fetch: fetchImpl }));
    return { code, out: out.text(), err: err.text(), sent };
  };
  const stored = async () => ({
    connect: Object.keys((await new OmegaConnectStore({ dir: home }).load()).credentials),
    keyring: Object.keys(loadAuthKeyring({ OMEGA_HOME: home, HOME: home } as NodeJS.ProcessEnv).providers)
  });

  it("omega login --vendor refuses another name in every form of the command, before a key is sent or stored", async () => {
    const key = "placeholder-value";
    for (const [args, names] of [
      [["--vendor=groq", "--provider", "openai", "--key", key], "openai and groq"],
      [["--vendor=groq", "--key", key, "--provider", "openai"], "openai and groq"],
      [["--provider=openai", "--vendor", "groq", "--api-key", key], "openai and groq"],
      [["--vendor=groq", "--provider", "openai", "--token", key], "openai and groq"],
      [["--vendor=openai", "--key", key, "--provider", "openrouter"], "openrouter and openai"],
      [["--vendor=openai", "--provider", "openai", "--key", key, "groq"], "groq and openai"],
      [["--vendor=openai", "--provider", "future-agi", "--api-key", key], "future-agi and openai"],
      [["--vendor=openai", "--provider", "custom", "--api-key", key], "custom and openai"],
      [["--vendor=openai", "--api-key", key, "--gateway-url", "https://gateway.example.com"], "future-agi and openai"],
      [["--vendor=openai", "--api-key", key, "futureagi"], "future-agi and openai"],
      [["--vendor=future-agi", "--provider", "openai", "--api-key", key], "openai and future-agi"],
      [["--vendor=future-agi", "--api-key", key, "groq"], "groq and future-agi"],
      [["--vendor=groq", "claude-code"], "anthropic and groq"]
    ] as const) {
      const line = `Two vendors are named, ${names}. Name one. Nothing was written.`;
      expect(await omegaLogin(args), args.join(" ")).toEqual({ code: 2, out: "", err: `${line}\n`, sent: [] });
      if (args.some((word) => word === "claude-code" || word === "futureagi")) continue; // these two forms take no --json
      expect(await omegaLogin([...args, "--json"]), args.join(" ")).toEqual({ code: 2, out: `${JSON.stringify({ ok: false, error: line })}\n`, err: "", sent: [] });
    }
    for (const [args, words] of [
      [["--vendor=nosuch", "--provider", "openai", "--key", key], "the --vendor name given (not shown)"],
      [["--vendor=groqq", "--provider=openai", "--api-key", key], "Unsupported vendor 'groqq'."],
      [["--vendor=openai", "--provider", "openai", "--key", key, "groqq"], "Unsupported vendor 'groqq'."],
      [["--vendor=future-agi", "--api-key", key, "groqq"], "Unsupported vendor 'groqq'."]
    ] as const) {
      expect(await omegaLogin(args), args.join(" ")).toMatchObject({ code: 2, out: "", err: expect.stringContaining(words), sent: [] });
    }
    expect(await stored()).toEqual({ connect: [], keyring: [] });
  });

  it("omega login --provider goes on as before when --vendor names the same provider, or nobody", async () => {
    for (const args of [
      ["--provider", "openai", "--key", "placeholder-value"],
      ["--provider", "openai", "--key", "placeholder-value", "groq"],
      ["--vendor=openai", "--provider", "openai", "--key", "placeholder-value"],
      ["--vendor=chatgpt", "--provider=openai", "--api-key", "placeholder-value"],
      ["--vendor=openai", "--provider", "openai", "--key", "placeholder-value", "--account", "groq"],
      ["--vendor=openai", "--provider", "openai", "--token", "groq"], // the value of a flag is no name
      ["--vendor=openai", "--provider", "openai", "--key", "placeholder-value", "--base-url", "groq"]
    ]) {
      expect(await omegaLogin(args), args.join(" ")).toMatchObject({ code: 0, err: "", sent: [] });
      expect(await stored(), args.join(" ")).toEqual({ connect: ["openai"], keyring: ["openai"] });
    }
    for (const args of [["--vendor=future-agi"], ["--vendor=gateway", "--provider", "future-agi"], []]) {
      const login = await omegaLogin([...args, "--api-key", "placeholder-value", "--gateway-url", "https://gateway.example.com"]);
      expect(login, args.join(" ")).toMatchObject({ code: 1, sent: ["gateway.example.com"] });
    }
  });
});
