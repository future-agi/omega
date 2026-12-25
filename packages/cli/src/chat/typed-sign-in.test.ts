import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { type ConnectVendor, OmegaConnectStore } from "../connect/store.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createProfile, setActiveProfile } from "./profiles.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

/** `--model openai/<model>` for a person who is signed in with ChatGPT. Every request goes to a stub. */
describe("a provider typed with a slash finds its sign-in", () => {
  let home: string;
  let sent: { to: string; key: string | null; model: string; all: string }[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-typed-sign-in-"));
    sent = [];
  });
  afterEach(() => {
    setManagedSettingsSystemPathForTests(undefined);
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  const save = (vendor: ConnectVendor, more: object = {}, dir = home) =>
    new OmegaConnectStore({ dir, env: { OMEGA_HOME: dir } }).setCredential({
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret("sign-in", "test"),
      source: "login",
      meta: { chatgptAccountId: "acct_test" },
      ...more,
    });

  /** Starts a chat and sends one message. Gives the start, or why there is none. */
  const start = async (
    args: readonly string[],
    more: Record<string, string> = {},
    options: Parameters<typeof resolveChatBackend>[2] = {},
  ) => {
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { hostname, pathname } = new URL(String(input));
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value;
      });
      if (hostname === "auth.openai.com")
        return Response.json({ access_token: "renewed", refresh_token: "next", expires_in: 3600 });
      const body = String(init?.body);
      const model = (JSON.parse(body) as { model: string }).model;
      const key = headers.authorization?.replace("Bearer ", "") ?? null;
      sent.push({ to: `${hostname}${pathname}`, key, model, all: JSON.stringify([headers, body]) });
      const runOut = key === "run-out";
      return Response.json({ detail: runOut ? "expired" : "stub" }, { status: runOut ? 401 : 400 });
    }) as typeof globalThis.fetch;
    vi.stubGlobal("fetch", fetch);
    const env = { HOME: home, OMEGA_HOME: home, ...more } as NodeJS.ProcessEnv;
    const chat = await resolveChatBackend({ env, fetch }, args, options);
    if (!chat.ok) return chat.message;
    const request = { messages: [{ role: "user", content: "hi" }] };
    await chat.provider.generate(request as never).catch(() => undefined);
    return chat;
  };
  const CHATGPT = "chatgpt.com/backend-api/codex/responses";
  const API = "api.openai.com/v1/responses";
  const typed = (name: string) => ["--model", name];

  it("sends what --backend openai sends with it", async () => {
    await save("openai");
    const chat = await start(typed("openai/gpt-6.2-sol"));
    await start(["--backend", "openai", "--model", "gpt-6.2-sol"]);
    expect(sent[0]).toMatchObject({ to: CHATGPT, key: "sign-in", model: "gpt-6.2-sol" });
    expect(sent[0]?.all).toBe(sent[1]?.all);
    expect(chat).toMatchObject({ model: "gpt-6.2-sol", impliedBackend: "openai" });
    await start(["--backend", "openai", ...typed("OpenAI/gpt-6-luna")]);
    expect(sent[2]).toMatchObject({ to: CHATGPT, model: "gpt-6-luna" });
  });

  it("sends the id that was typed, also where it is a short name elsewhere", async () => {
    await save("openai");
    await start(typed("openai/gpt-5"));
    expect(sent.map((each) => each.model)).toEqual(["gpt-5"]);
  });

  it("renews a sign-in that has run out", async () => {
    const refreshToken = new RedactedSecret("refresh", "test");
    const secret = new RedactedSecret("run-out", "test");
    await save("openai", { secret, refreshToken, expiresAt: Date.now() - 60_000 });
    await start(typed("openai/gpt-6-luna"));
    expect(sent.at(-1)).toMatchObject({ to: CHATGPT, key: "renewed", model: "gpt-6-luna" });
  });

  it("goes on with the key when there are both, as before", async () => {
    await save("openai");
    await start(typed("openai/gpt-6.2-sol"), { OPENAI_API_KEY: "key" });
    expect(sent).toMatchObject([{ to: API, key: "key" }]);
  });

  it("says at each start with the key that it is billed, and how to use the sign-in", async () => {
    const printed: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => printed.push(String(text)) > 0);
    const shown: string[] = [];
    const onNotice = (line: string) => void shown.push(line);
    const key = { OPENAI_API_KEY: "key" };
    const said = async (name: string, more: Record<string, string> = key) => {
      printed.length = shown.length = 0;
      await start(typed(name), more, { chatTurns: true });
      await start(typed(name), more, { chatTurns: true, onNotice });
      return [printed.join(""), ...shown];
    };
    // Without a sign-in there is nothing to say.
    expect(await said("openai/gpt-6-luna")).toEqual([""]);
    await save("openai");
    const line =
      "OpenAI bills each request with the key in OPENAI_API_KEY, and your ChatGPT sign-in is not used. " +
      "To use the sign-in, start with: omega chat --backend openai";
    const expected = [`omega chat: ${line} --model gpt-6-luna\n`, `${line} --model gpt-6-luna`];
    await start(typed("openai/gpt-6-luna"), {}, { chatTurns: true });
    expect(await said("openai/gpt-6-luna")).toEqual(expected);
    expect(await said("openai/gpt-6-luna")).toEqual(expected);
    // The sign-in does not list every model of the API.
    expect((await said("openai/gpt-4o-mini"))[1]).toBe(line);
    expect(await said("openai/gpt-6-luna", {})).toEqual([""]);
    const own = { ...key, OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    expect(await said("openai/gpt-6-luna", own)).toEqual([""]);
    setManagedSettingsSystemPathForTests(path.join(home, "rules.json"));
    const rule = JSON.stringify({ auth: { allowedLoginMethods: ["api-key"] } });
    writeFileSync(path.join(home, "rules.json"), rule);
    expect((await said("openai/gpt-6-luna")).join("")).not.toContain("ChatGPT");
  });

  it("finds either of the two sign-ins of OpenAI, by either name", async () => {
    await save("openai-chatgpt");
    for (const name of ["openai", "openai-chatgpt"]) await start(typed(`${name}/gpt-6-luna`));
    expect(sent).toMatchObject([
      { to: API, key: "sign-in", model: "gpt-6-luna" },
      { to: API, key: "sign-in", model: "gpt-6-luna" },
    ]);
    await save("openai", { secret: new RedactedSecret("other", "test") });
    for (const name of ["openai", "openai-chatgpt"]) await start(typed(`${name}/gpt-6-luna`));
    expect(sent.slice(2).map((each) => each.key)).toEqual(["other", "sign-in"]);
  });

  it("finds the one in the home that keys come from while a profile is saved", async () => {
    await save("openai");
    const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    createProfile({ env, name: "work" });
    setActiveProfile(env, "work");
    expect(await start(typed("openai/gpt-6-luna"))).toMatchObject({ credentialHome: home });
    expect(sent).toMatchObject([{ to: CHATGPT, key: "sign-in" }]);
    const own = path.join(home, "profiles", "work");
    mkdirSync(own, { recursive: true });
    await save("openai", { secret: new RedactedSecret("own", "test") }, own);
    await start(typed("openai/gpt-6-luna"));
    await start(["--backend", "openai", "--model", "gpt-6-luna"]);
    expect(sent.slice(1).map((each) => each.key)).toEqual(["own", "own"]);
  });

  it("says what is missing when there is none, and asks no other provider", async () => {
    const missing = /^no_credential: No openai credential is configured here\./u;
    expect(await start(typed("openai/gpt-6-luna"))).toMatch(missing);
    await save("xai");
    expect(await start(typed("openai/gpt-6-luna"))).toMatch(missing);
    await save("openai");
    const other = ["--backend", "openrouter", ...typed("openai/gpt-6-luna")];
    expect(await start(other)).toMatch(/openrouter/u);
    const named = ["--backend", "openai", ...typed("openai/gpt-6-luna")];
    rmSync(path.join(home, "connect.json"));
    await save("openai-chatgpt");
    expect(await start(named)).toMatch(missing);
    expect(sent).toEqual([]);
  });

  it("goes on as the chat that --backend starts", async () => {
    const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    for (const [saved, name, model] of [
      ["openai", "openai", "gpt-6-luna"],
      ["openai-chatgpt", "openai", "gpt-6-luna"],
      ["openai", "openai-chatgpt", "gpt-6-luna"],
      ["openai", "openai", "gpt-5"],
    ] as const) {
      rmSync(path.join(home, "connect.json"), { force: true });
      await save(saved);
      const io = { env, workspace: home };
      const startup = await resolveChatStartupRuntime(typed(`${name}/${model}`), io);
      if (!startup.ok) throw new Error(startup.message);
      const named = { chatVendor: saved, requestedBackend: saved, model };
      expect(startup.runtime).toMatchObject(named);
      expect(startup.runtime.requestedModel).toBeUndefined();
      // What starts again from these arguments finds the same sign-in and sends the same id.
      sent = [];
      await start(typed(`${name}/${model}`));
      await start(startup.runtime.cfgArgs);
      expect(sent[1]?.all).toBe(sent[0]?.all);
    }
  });

  it("holds the company's rules on providers and sign-ins, as with --backend openai", async () => {
    const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    setManagedSettingsSystemPathForTests(path.join(home, "rules.json"));
    const allowed = async (auth: object, args: readonly string[]) => {
      writeFileSync(path.join(home, "rules.json"), JSON.stringify({ auth }));
      const startup = await resolveChatStartupRuntime([...args], { env, workspace: home });
      if (!startup.ok) throw new Error(JSON.stringify(startup));
      const { chatVendor } = startup.runtime;
      const input = { args, workspaceRoot: home, env };
      const started = {
        started: startup.runtime,
        ...(chatVendor !== undefined ? { resolvedVendor: chatVendor } : {}),
      };
      const before = evaluateChatManagedLaunchPolicy({ ...input, preflightOnly: true }).ok;
      return before && evaluateChatManagedLaunchPolicy({ ...input, ...started }).ok;
    };
    for (const vendor of ["openai", "openai-chatgpt"] as const) {
      rmSync(path.join(home, "connect.json"), { force: true });
      await save(vendor);
      for (const [auth, expected] of [
        [{ allowedProviders: ["anthropic"] }, false],
        [{ allowedProviders: [vendor] }, true],
        [{ allowedLoginMethods: ["oauth-browser"] }, true],
        [{ allowedLoginMethods: ["api-key"] }, false],
        [{ forceLoginMethod: "oauth-browser" }, true],
      ] as const) {
        const asBackend = await allowed(auth, ["--backend", vendor, "--model", "gpt-6-luna"]);
        const text = `${vendor} ${JSON.stringify(auth)}`;
        expect([asBackend, await allowed(auth, typed(`${vendor}/gpt-6-luna`))], text).toEqual([
          expected,
          expected,
        ]);
      }
    }
    // The other of the two sign-ins has a name of its own in the rules.
    expect(await allowed({ allowedProviders: ["openai"] }, typed("openai/gpt-6-luna"))).toBe(false);
    expect(sent).toEqual([]);
  });
});
