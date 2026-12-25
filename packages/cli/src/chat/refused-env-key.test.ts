import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { envKeyToAsk } from "../chat-command/env-key-question.js";
import { resolveConnectBackend } from "../connect/backend.js";
import { keyGoesToOtherServer } from "../connect/own-address.js";
import { inspectFastAuthStatus } from "../startup-fast-path.js";
import { resolveSocietyModel } from "../society-run-command.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { readChatModelMemory } from "./chat-model-memory.js";
import { argsWithNamedProvider } from "./line-model-target.js";
import { mcpServerAuthState } from "./mcp-auth-state.js";
import { resolveMcpHttpAuthToken, resolvePlaceholderEnv } from "./mcp-bridge.js";
import { describeMcpProbeAuth } from "./mcp-probe.js";
import { createProfile, profileHome } from "./profiles.js";
import { signInElsewhereLine } from "./saved-payer.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import { envBeforeTaking } from "./taken-env-keys.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { resolveTuiProviderRebind } from "./tui/provider-rebind.js";
import {
  dropRefusedEnvKeys,
  personAutoChoice,
  refuseEnvKey,
  refusedKeyInUseLine,
  rememberEnvKey,
  storedChatChoice,
  storedChatChoiceLine,
} from "./unnamed-model.js";

/** A person said no to the key in the environment and saved another one: the request has to carry the saved one. */

const scratch = mkdtempSync(path.join(tmpdir(), "omega-refused-key-"));
let sent: string[] = [];
let hosts: string[] = [];

/** Answers every request here, whatever its host is, and keeps the key it carried. */
const answer = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
  sent.push(headers.get("authorization") ?? "");
  hosts.push(new URL(input instanceof Request ? input.url : input).host);
  const message = { role: "assistant", content: "ok" };
  return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }] });
}) as typeof fetch;

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const streams = [process.stdin, process.stdout] as const;
const before = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
function terminal(stdin: boolean, stdout: boolean): void {
  [stdin, stdout].forEach((value, index) =>
    Object.defineProperty(streams[index]!, "isTTY", { value, configurable: true }),
  );
}
beforeEach(() => {
  sent = [];
  hosts = [];
  vi.stubGlobal("fetch", answer);
  terminal(true, true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  streams.forEach((stream, index) => {
    const descriptor = before[index];
    if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
    else Object.defineProperty(stream, "isTTY", descriptor);
  });
});

function launch(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = path.join(mkdtempSync(path.join(scratch, "case-")), ".omega");
  mkdirSync(home, { mode: 0o700 });
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.dirname(home),
    OMEGA_HOME: home,
    OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
    OPENAI_API_KEY: "fake-refused",
    ...extra,
  };
}

async function save(env: NodeJS.ProcessEnv, vendor: ConnectVendor = "openai"): Promise<void> {
  await new OmegaConnectStore({ dir: env["OMEGA_HOME"]! }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret("fake-saved", "refused-key-test"),
    source: "manual",
  });
}

async function ask(provider: ModelProvider): Promise<void> {
  await provider.generate({
    agent: { id: "t", name: "t", instructions: "t", model: "gpt-4o" },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"],
  });
}

async function keySent(env: NodeJS.ProcessEnv, args: readonly string[]): Promise<string> {
  const backend = await resolveChatBackend({ env, fetch: answer }, args);
  if (!backend.ok) throw new Error(backend.message);
  await ask(backend.provider);
  return sent.at(-1)!;
}

describe("a key variable the person said no to", () => {
  it("gives way to a key in a file, also where Omega chooses the provider", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    writeFileSync(path.join(env["OMEGA_HOME"]!, "openai.key"), "fake-file", { mode: 0o600 });
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-file");
  });

  it("gives way to the key saved for that provider, however the chat names it", async () => {
    for (const args of [
      ["--backend", "openai"],
      ["--model", "openai/gpt-4o"],
    ]) {
      const env = launch();
      refuseEnvKey(env, "OPENAI_API_KEY");
      await save(env);
      expect(await keySent(env, args), args.join(" ")).toBe("Bearer fake-saved");
    }
  });

  it("is the saved key in the line that says what answers", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    await save(env);
    const choice = await storedChatChoice([], env);
    expect(storedChatChoiceLine(choice!, "gpt-4o")).toBe(
      "Using OpenAI (gpt-4o) with your saved key.",
    );
  });

  it("stays usable by name while nothing is saved, and gives way in the same chat once a key is", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-refused");
    await save(env);
    const rebind = await resolveTuiProviderRebind({ vendor: "openai", model: "gpt-4o", env });
    if (!rebind.ok) throw new Error(rebind.reason);
    await ask(rebind.rebind.provider);
    expect(sent.at(-1)).toBe("Bearer fake-saved");
  });

  it("is not handed to an omega the chat starts, which has no terminal of its own", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    await save(env);
    await keySent(env, ["--backend", "openai"]);
    const child = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(String(process.env.OPENAI_API_KEY))"],
      { env, encoding: "utf8" },
    );
    expect(child.stdout).toBe("undefined");
    terminal(false, false);
    expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-saved");
  });

  it("gives way when only the output or only the input is a pipe", async () => {
    for (const [stdin, stdout] of [
      [true, false],
      [false, true],
    ] as const) {
      const env = launch();
      refuseEnvKey(env, "OPENAI_API_KEY");
      await save(env);
      terminal(stdin, stdout);
      expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-saved");
    }
  });

  it("wins in a script and in CI as before, and the line there names it", async () => {
    for (const ci of [undefined, "true"]) {
      const env = launch(ci === undefined ? {} : { CI: ci });
      refuseEnvKey(env, "OPENAI_API_KEY");
      await save(env);
      if (ci === undefined) terminal(false, false);
      else terminal(true, true);
      expect((await storedChatChoice([], env))?.credential).toEqual({ envVar: "OPENAI_API_KEY" });
      expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-refused");
    }
  });

  it("follows the same rule in omega society run", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    await save(env);
    const workspace = path.join(env["HOME"]!, "work");
    mkdirSync(workspace);
    const model = await resolveSocietyModel(undefined, env, workspace);
    if (!model.ok) throw new Error(model.message);
    await ask(model.provider);
    expect(sent.at(-1)).toBe("Bearer fake-saved");
  });

  it("takes every key variable of the provider with it, also for a key saved as a file", async () => {
    const env = launch({ ANTHROPIC_API_KEY: "fake-a", ANTHROPIC_AUTH_TOKEN: "fake-b" });
    refuseEnvKey(env, "ANTHROPIC_API_KEY");
    writeFileSync(path.join(env["OMEGA_HOME"]!, "anthropic.key"), "fake-file\n", { mode: 0o600 });
    await dropRefusedEnvKeys(env);
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(env["OPENAI_API_KEY"]).toBe("fake-refused");
  });
});

describe("a chat that still runs on a refused key variable", () => {
  const start = async (env: NodeJS.ProcessEnv, args: readonly string[]) => {
    const started = await resolveChatStartupRuntime(args, {
      env,
      workspace: env["HOME"]!,
      fetch: answer,
    });
    if (!started.ok) throw new Error(started.message);
    return started.runtime.storedChoiceLine;
  };
  const line =
    /^Using OpenAI \(gpt-4o\) with the key in OPENAI_API_KEY\. You said no to this key before/u;

  it("says so when the folder's settings name its provider and the saved key is gone", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    mkdirSync(path.join(env["HOME"]!, ".omega"), { recursive: true });
    writeFileSync(
      path.join(env["HOME"]!, ".omega", "chat.config.json"),
      JSON.stringify({ backend: "openai", model: "gpt-4o" }),
    );
    expect(await start(env, [])).toMatch(line);
    await save(env);
    expect(await start(env, [])).toBeUndefined();
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
  });

  it("says nothing in a script, and nothing about a key nobody said no to", async () => {
    const env = launch();
    expect(await start(env, ["--backend", "openai", "--model", "gpt-4o"])).toBeUndefined();
    refuseEnvKey(env, "OPENAI_API_KEY");
    expect(await start(env, ["--backend", "openai", "--model", "gpt-4o"])).toMatch(line);
    terminal(false, false);
    expect(await start(env, ["--backend", "openai", "--model", "gpt-4o"])).toBeUndefined();
  });

  /** A saved Future AGI login: it answers for `--model openai/<model>` too, unless `--backend` names the provider. */
  const signInToGateway = (env: NodeJS.ProcessEnv) =>
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.test",
        authMode: "device",
        accessToken: "fake-login",
        user: { id: "user", email: "user@example.test", name: "User" },
        org: { id: "org", name: "Org", plan: "free" },
      },
      env,
    );
  const WAYS = [
    { login: false, args: ["--backend", "openai", "--model", "gpt-4o"], key: "fake-refused" },
    { login: false, args: ["--model", "openai/gpt-4o"], key: "fake-refused" },
    { login: true, args: ["--backend", "openai", "--model", "gpt-4o"], key: "fake-refused" },
    { login: true, args: ["--model", "openai/gpt-4o"], key: "fake-login" },
  ];

  it("says so only when the request carries that key, not when a saved Future AGI login answers", async () => {
    for (const { login, args, key } of WAYS) {
      const env = launch();
      refuseEnvKey(env, "OPENAI_API_KEY");
      if (login) signInToGateway(env);
      const started = await resolveChatStartupRuntime(args, {
        env,
        workspace: env["HOME"]!,
        fetch: answer,
      });
      if (!started.ok) throw new Error(started.message);
      await ask(started.runtime.provider);
      expect(sent.at(-1), args.join(" ")).toBe(`Bearer ${key}`);
      if (key === "fake-refused") expect(started.runtime.storedChoiceLine).toMatch(/You said no/u);
      else expect(started.runtime.storedChoiceLine).toBeUndefined();
    }
  });

  it("says so when a gateway key is there too and the provider's own key is the one sent", async () => {
    const env = launch({ CLOVA_API_KEY: "fake-refused" });
    delete env["OPENAI_API_KEY"];
    env["AGENTCC_API_KEY"] = "sk-agentcc-test-fixture-12345678";
    refuseEnvKey(env, "CLOVA_API_KEY");
    const started = await resolveChatStartupRuntime(["--model", "clova/HCX-005"], {
      env,
      workspace: env["HOME"]!,
      fetch: answer,
    });
    if (!started.ok) throw new Error(started.message);
    await ask(started.runtime.provider);
    expect(sent.at(-1)).toBe("Bearer fake-refused");
    expect(started.runtime.storedChoiceLine).toContain(
      "with the key in CLOVA_API_KEY. You said no",
    );
  });

  it("says so in the full screen by the same rule", async () => {
    for (const { login, args, key } of WAYS) {
      const env = launch({ OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" });
      refuseEnvKey(env, "OPENAI_API_KEY");
      if (login) signInToGateway(env);
      const said: string[] = [];
      const workspace = env["HOME"]!;
      const controller = createLiveTuiController({
        args: [...args, "--no-society-auto", "--lean"],
        workspaceRoot: workspace,
        io: { memory: new InMemoryMemoryStore(), workspace, fetch: answer, env },
      });
      const nothing = () => {};
      await controller.start({
        onMessage: (message) => void said.push(message.text),
        onStreamDelta: nothing,
        onStreamEnd: nothing,
        onTool: nothing,
        onThinking: nothing,
        onStatus: nothing,
        onApproval: nothing,
        onModelOptions: nothing,
        onSocietyTree: nothing,
        onExit: nothing,
      });
      controller.submit("hello there");
      await vi.waitFor(() => expect(sent).toContain(`Bearer ${key}`), { timeout: 20_000 });
      await controller.shutdown?.();
      const lines = said.filter((text) => /You said no to this key/u.test(text));
      expect(lines, args.join(" ")).toHaveLength(key === "fake-refused" ? 1 : 0);
      sent = [];
    }
  }, 120_000);
});

describe("--model auto for a person who said no to a key variable", () => {
  /** The one other way to save a key: `omega providers add <provider> --key-stdin`. */
  const add = (env: NodeJS.ProcessEnv, vendor: ConnectVendor) =>
    new OmegaProviderStore({ env }).addAccount({
      providerId: vendor,
      label: vendor,
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("fake-saved", "refused-key-test") },
    });

  it("starts on the provider they saved a key for, however it was saved", async () => {
    for (const saveKey of [save, add])
      for (const vendor of ["groq", "openai"] as const) {
        const env = launch();
        refuseEnvKey(env, "OPENAI_API_KEY");
        await saveKey(env, vendor);
        expect(await keySent(env, ["--model", "auto"]), `${saveKey.name} ${vendor}`).toBe(
          "Bearer fake-saved",
        );
        expect(hosts.at(-1)).toBe(vendor === "groq" ? "api.groq.com" : "127.0.0.1:9");
      }
  });

  it("starts with no model when nothing is saved, like a chat without it; with a pipe it names the way to connect", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    const io = { env, fetch: answer };
    const chat = await resolveChatBackend(io, ["--model", "auto"]);
    expect(chat).toMatchObject({ ok: true, keylessFallback: true });
    for (const [stdin, stdout] of [
      [true, false],
      [false, true],
    ] as const) {
      terminal(stdin, stdout);
      expect(await resolveChatBackend(io, ["--model", "auto"])).toEqual({
        ok: false,
        message:
          "--model auto found only a key you said no to, and nothing else is saved, so nothing was sent. Connect a provider with `omega login <vendor> --api-key`, or name the one to use with --backend.",
      });
    }
    expect(sent).toEqual([]);
  });

  it("takes the next variable they did not say no to", async () => {
    const env = launch({ GROQ_API_KEY: "fake-other" });
    refuseEnvKey(env, "OPENAI_API_KEY");
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-other");
  });

  it("changes nothing for a person who said no to no variable", async () => {
    const env = launch({ GROQ_API_KEY: "fake-other" });
    await add(env, "groq");
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-refused");
    const own = await personAutoChoice(env);
    expect([own.saved.size, own.refused.size]).toEqual([0, 0]);
    const bare = launch();
    delete bare["OPENAI_API_KEY"];
    expect(
      await resolveChatBackend({ env: bare, fetch: answer }, ["--model", "auto"]),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("none is connected"),
    });
  });

  it("stays on the provider that --backend names", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    await save(env, "groq");
    expect(await keySent(env, ["--backend", "openai", "--model", "auto"])).toBe(
      "Bearer fake-refused",
    );
    expect((await personAutoChoice(env, "openai")).refused.has("openai")).toBe(false);
  });

  it("chooses in a script as before", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    terminal(false, false);
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-refused");
    await save(env, "groq");
    const own = await personAutoChoice(env);
    expect([own.saved.size, own.refused.size]).toEqual([0, 0]);
  });

  it("leaves out a custom provider and a variable's second name, but not a provider with a key of its own", async () => {
    const env = launch({ ANTHROPIC_AUTH_TOKEN: "fake-b", GROQ_API_KEY: "fake-g" });
    customProvider(env);
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GROQ_API_KEY"])
      refuseEnvKey(env, name);
    await save(env, "groq");
    const headers = (name: string) => ({
      baseUrl: "http://127.0.0.1:9/v1",
      headers: { "x-api-key": { env: name }, "x-team": "OPENAI_API_KEY" },
      defaultModel: "model-a",
    });
    const providers = { "by-header": headers("OPENAI_API_KEY"), "own-header": headers("TEAM_KEY") };
    writeFileSync(path.join(env["OMEGA_HOME"]!, "models.json"), JSON.stringify({ providers }));
    const { refused, saved } = await personAutoChoice(env);
    expect(refused.has("my-proxy")).toBe(true);
    expect(refused.has("by-header")).toBe(true);
    expect(refused.has("own-header")).toBe(false);
    expect((await personAutoChoice(env, "by-header")).refused.has("by-header")).toBe(false);
    expect(refused.has("openai")).toBe(true);
    expect(refused.has("anthropic")).toBe(true);
    expect(refused.has("groq")).toBe(false);
    expect([...saved.keys()]).toEqual(["groq"]);
  });
});

function customProvider(env: NodeJS.ProcessEnv): void {
  const file = path.join(env["OMEGA_HOME"]!, "custom.json");
  const provider = {
    id: "my-proxy",
    kind: "openai-compatible",
    label: "My proxy",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "model-a",
  };
  writeFileSync(file, JSON.stringify({ providers: [provider] }), { mode: 0o600 });
  env["OMEGA_PROVIDERS_FILE"] = file;
}

describe("a no in the default home, for a chat in another profile", () => {
  /** Someone who said no to OPENAI_API_KEY in the default home and has a Groq variable; the chat is in the profile `work`. */
  function inProfile(): { env: NodeJS.ProcessEnv; home: NodeJS.ProcessEnv } {
    const home = launch({ GROQ_API_KEY: "fake-other" });
    refuseEnvKey(home, "OPENAI_API_KEY");
    createProfile({ name: "work", env: home });
    return { home, env: { ...home, OMEGA_PROFILE: "work" } };
  }

  it("counts where Omega chooses the provider, not where the person names it", async () => {
    const { env } = inProfile();
    expect((await personAutoChoice(env)).refused.has("openai")).toBe(true);
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-other");
    expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-refused");
    const named = await resolveChatBackend({ env, fetch: answer }, ["--backend", "openai"]);
    if (!named.ok) throw new Error(named.message);
    expect(refusedKeyInUseLine(named.provider, "gpt-4o", env)).toContain(
      "You said no to this key before",
    );
    terminal(false, false);
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-refused");
  });

  it("leaves the variable aside for the key saved in the profile, or in a file there", async () => {
    const saved = inProfile().env;
    await save({ ...saved, OMEGA_HOME: profileHome(saved) });
    for (const args of [
      ["--model", "auto"],
      ["--backend", "openai"],
    ])
      expect(await keySent({ ...saved }, args), args.join(" ")).toBe("Bearer fake-saved");
    const inFile = inProfile().env;
    writeFileSync(path.join(profileHome(inFile), "openai.key"), "fake-file", { mode: 0o600 });
    expect(await keySent({ ...inFile }, ["--backend", "openai"])).toBe("Bearer fake-file");
  });

  it("gives way to a yes in the profile, and each home keeps only its own answers", async () => {
    const { env, home } = inProfile();
    expect((await envKeyToAsk([], { env }))?.envVar).toBe("OPENAI_API_KEY");
    refuseEnvKey(env, "GROQ_API_KEY");
    expect(readChatModelMemory(env)).toEqual({ envKeys: [], refusedEnvKeys: ["GROQ_API_KEY"] });
    expect((await personAutoChoice(home)).refused.has("groq")).toBe(false);
    rememberEnvKey(env, "OPENAI_API_KEY");
    expect(readChatModelMemory(env).envKeys).toEqual(["OPENAI_API_KEY"]);
    expect(await keySent(env, ["--model", "auto"])).toBe("Bearer fake-refused");
    expect(readChatModelMemory(home)).toEqual({ envKeys: [], refusedEnvKeys: ["OPENAI_API_KEY"] });
  });
});

describe("a no in the default home, where a variable sends the requests to another server", () => {
  /** A Claude sign-in stands beside ANTHROPIC_API_KEY, which the person said no to in the default home. */
  async function signedIn(profile?: string): Promise<NodeJS.ProcessEnv> {
    const home = launch({
      ANTHROPIC_API_KEY: "fake-refused",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    });
    refuseEnvKey(home, "ANTHROPIC_API_KEY");
    if (profile !== undefined) createProfile({ name: profile, env: home });
    const env = profile === undefined ? home : { ...home, OMEGA_PROFILE: profile };
    await new OmegaConnectStore({ dir: profileHome(env) }).setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("fake-signed-in", "refused-key-test"),
      source: "manual",
    });
    return env;
  }

  it.each([undefined, "work"])(
    "the sign-in goes there in a chat, a script and omega run (profile %s)",
    async (profile) => {
      const env = await signedIn(profile);
      for (const person of [true, false]) {
        terminal(person, person);
        for (const args of [
          ["--backend", "anthropic"],
          ["--model", "auto"],
        ]) {
          const backend = await resolveChatBackend({ env: { ...env }, fetch: answer }, args);
          if (!backend.ok) throw new Error(backend.message);
          await ask(backend.provider).catch(() => undefined); // the answer is not in the form of this provider
          expect(sent.at(-1), `${args.join(" ")}, person ${person}`).toBe("Bearer fake-signed-in");
        }
        const run = await resolveConnectBackend({
          vendor: "anthropic",
          env: { ...env },
          fetch: answer,
        });
        if (!run.ok) throw new Error(run.reason);
        await ask(run.provider).catch(() => undefined);
        expect(sent.at(-1), `omega run, person ${person}`).toBe("Bearer fake-signed-in");
      }
      const status = () =>
        inspectFastAuthStatus(env, undefined, ["anthropic"]).vendors.find(
          ({ vendor }) => vendor === "anthropic",
        );
      expect(status()?.envVar).toBeUndefined();
      const signedInRun = await resolveConnectBackend({ vendor: "anthropic", env });
      const line = signedInRun.ok
        ? signInElsewhereLine(signedInRun.provider, env)
        : signedInRun.reason;
      expect(line).toContain("You said no to the key in ANTHROPIC_API_KEY.");
      if (profile === undefined) return;
      rememberEnvKey(env, "ANTHROPIC_API_KEY");
      expect(keyGoesToOtherServer("anthropic", env)).toBe(true);
      expect(status()?.envVar).toBe("ANTHROPIC_API_KEY");
    },
  );

  it.each([undefined, "work"])(
    "a model's name alone does not choose the provider of that key (profile %s)",
    async (profile) => {
      const home = launch();
      customProvider(home);
      refuseEnvKey(home, "OPENAI_API_KEY");
      if (profile !== undefined) createProfile({ name: profile, env: home });
      const env = profile === undefined ? home : { ...home, OMEGA_PROFILE: profile };
      expect(argsWithNamedProvider(["--model", "model-a"], undefined, { env })).toEqual([
        "--model",
        "model-a",
      ]);
      const backend = await resolveChatBackend({ env, fetch: answer }, ["--model", "model-a"]);
      expect(backend.ok ? "went on" : backend.message).toMatch(/OPENAI_API_KEY/u);
    },
  );
});

describe("a tool server that names a refused key variable", () => {
  it("still gets it, from the environment and as a bearer, while the chat uses the saved key", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    await save(env);
    expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-saved");
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    const nothingSaved = () => undefined;
    expect(resolvePlaceholderEnv({ OPENAI_API_KEY: "" }, env, nothingSaved)).toEqual({
      OPENAI_API_KEY: "fake-refused",
    });
    expect(resolvePlaceholderEnv({ KEY: "${OPENAI_API_KEY}" }, env, nothingSaved)).toEqual({
      KEY: "fake-refused",
    });
    const remote = { name: "docs", url: "https://mcp.example/mcp", authTokenEnv: "OPENAI_API_KEY" };
    expect(resolveMcpHttpAuthToken(remote, env, nothingSaved)).toBe("fake-refused");
    expect(describeMcpProbeAuth(remote, env)).toBe("bearer OPENAI_API_KEY (set in env)");
    expect(mcpServerAuthState({ name: "files", envKeys: ["OPENAI_API_KEY"] }, env).state).toBe(
      "ready",
    );
  });

  it("does not get one that its settings do not name, and the chat that /cd starts has them all", async () => {
    const env = launch();
    refuseEnvKey(env, "OPENAI_API_KEY");
    await save(env);
    await dropRefusedEnvKeys(env);
    expect(resolvePlaceholderEnv({ OTHER: "" }, env, () => undefined)).toEqual({});
    expect(envBeforeTaking(env)).toMatchObject({
      OPENAI_API_KEY: "fake-refused",
      HOME: env["HOME"],
    });
  });
});

describe("a key variable nobody said no to", () => {
  it("wins over a saved key as before, whether the person agreed to it or was never asked", async () => {
    for (const agreed of [true, false]) {
      const env = launch();
      if (agreed) rememberEnvKey(env, "OPENAI_API_KEY");
      await save(env);
      expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-refused");
    }
  });

  it("does not lose its place when another provider's variable was refused", async () => {
    const env = launch({ DEEPSEEK_API_KEY: "fake-ds" });
    refuseEnvKey(env, "DEEPSEEK_API_KEY");
    await save(env);
    await save(env, "deepseek");
    expect(await keySent(env, ["--backend", "openai"])).toBe("Bearer fake-refused");
    expect(env["DEEPSEEK_API_KEY"]).toBeUndefined();
  });
});
