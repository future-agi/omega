import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { envKeyToAsk } from "../chat-command/env-key-question.js";
import { chatCommand } from "../chat-command.js";
import { saveProviderCredential } from "../auth/keyring.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectAuthMode, type ConnectVendor } from "../connect/store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createProfile, profileHome } from "./profiles.js";
import { setModelRegistryProjectRoot } from "../connect/model-registry-overlay.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import {
  addedEndpointChoice,
  rememberEnvKey,
  chatRouteNamed,
  readChatModelMemory,
  rememberChatVendor,
  storedChatChoice,
  storedChatChoiceLine,
} from "./unnamed-model.js";
import { createLiveTuiController } from "./tui/live-controller.js";

/**
 * A provider the person signed in to, or whose key they saved, answers a plain `omega chat`: no `--backend`, no saved
 * choice. Before, only the full screen used it; line mode, piped input, a prompt argument and `--json` ran the offline
 * echo or refused.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "omega-unnamed-model-"));
let server: Server;
let baseUrl = "";
let asked: string[] = [];
let status = 200;

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method !== "POST") return void response.writeHead(404).end();
      asked.push(`${request.headers.authorization ?? ""} ${body}`);
      if (status !== 200)
        return void response
          .writeHead(status, { "content-type": "application/json" })
          .end('{"error":{"message":"Incorrect API key provided.","code":"invalid_api_key"}}');
      if ((JSON.parse(body) as { stream?: boolean }).stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "a real answer" }, finish_reason: null }] })}\n\n`,
        );
        response.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
        );
        return void response.end("data: [DONE]\n\n");
      }
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "a real answer" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
beforeEach(() => {
  asked = [];
  status = 200;
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(scratch, { recursive: true, force: true });
});

interface Setup {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly workspace: string;
}

async function setup(
  saved: Partial<Record<ConnectVendor, ConnectAuthMode>>,
  extra: NodeJS.ProcessEnv = {},
): Promise<Setup> {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const home = path.join(root, ".omega");
  const workspace = path.join(root, "work");
  mkdirSync(workspace, { recursive: true });
  const store = new OmegaConnectStore({ dir: home });
  for (const [vendor, authMode] of Object.entries(saved) as [ConnectVendor, ConnectAuthMode][]) {
    await store.setCredential({
      vendor,
      authMode,
      secret: new RedactedSecret(`fake-${vendor}-saved`, `${vendor}-test`),
      source: "manual",
    });
  }
  return {
    home,
    workspace,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      OMEGA_HOME: home,
      OMEGA_NO_UPDATE_CHECK: "1",
      OPENAI_BASE_URL: baseUrl,
      ...extra,
    },
  };
}

async function chat(
  at: Setup,
  args: readonly string[],
  options: {
    readonly piped?: string;
    readonly isTty?: boolean;
    readonly sessionStore?: InMemoryDurableRunStore;
  } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await chatCommand(args, {
    stdout: { write: (value: string) => (out.push(value), true) },
    stderr: { write: (value: string) => (err.push(value), true) },
    ...(options.piped !== undefined
      ? {
          stdin: (async function* () {
            yield options.piped!;
          })(),
        }
      : {}),
    isTty: options.isTty ?? false,
    color: false,
    env: at.env,
    workspace: at.workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: options.sessionStore ?? new InMemoryDurableRunStore(),
  });
  return { code, out: out.join(""), err: err.join("") };
}

describe("which saved provider a plain chat uses", () => {
  it("one saved key: that provider, and the line says which", async () => {
    const at = await setup({ groq: "apiKey" });
    const choice = await storedChatChoice([], at.env);
    expect(choice).toEqual({
      vendor: "groq",
      authMode: "apiKey",
      credential: "key",
      usedLast: false,
    });
    expect(storedChatChoiceLine(choice!, "llama")).toBe("Using Groq (llama) with your saved key.");
  });

  it("a saved sign-in reads as a sign-in", async () => {
    const at = await setup({ xai: "oauth" });
    expect(storedChatChoiceLine((await storedChatChoice([], at.env))!, "grok")).toBe(
      "Using xAI (grok) with your saved sign-in.",
    );
  });

  it("several: the first in setup order, then the one used last, and the line says how to change it", async () => {
    const at = await setup({ groq: "apiKey", openai: "apiKey" });
    const first = (await storedChatChoice([], at.env))!;
    expect(first).toMatchObject({ vendor: "openai", usedLast: false, other: "groq" });
    expect(storedChatChoiceLine(first, "gpt")).toBe(
      "Using OpenAI (gpt) with your saved key, the first of your saved providers. To change it: /model in the chat, or start with --backend groq.",
    );
    await rememberChatVendor(at.env, "groq");
    const last = (await storedChatChoice([], at.env))!;
    expect(last).toMatchObject({ vendor: "groq", usedLast: true, other: "openai" });
    expect(storedChatChoiceLine(last, "llama")).toContain(
      "the provider you used last. To change it: /model in the chat, or start with --backend openai.",
    );
  });

  it("a chat in a folder bound to a profile remembers the provider that answered in that profile, not in the default one", async () => {
    const at = await setup({ groq: "apiKey", openai: "apiKey" });
    const work = { ...at.env, OMEGA_PROFILE: "work" };
    createProfile({ name: "work", env: at.env });
    await new OmegaConnectStore({ dir: profileHome(work) }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("fake-openai-work", "openai-test"),
      source: "manual",
    });
    mkdirSync(path.join(at.workspace, ".omega"), { recursive: true });
    writeFileSync(path.join(at.workspace, ".omega", "chat.config.json"), '{"profile":"work"}');
    recordDirectoryTrustDecision({
      workspaceRoot: at.workspace,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env: at.env,
    });
    // As the full screen starts: the environment names no profile.
    const controller = createLiveTuiController({
      args: ["--backend", "openai", "--no-memory"],
      workspaceRoot: at.workspace,
      io: {
        env: at.env,
        fetch: async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (!url.startsWith(baseUrl)) throw new Error("only the server of this test is asked");
          return await fetch(input, init);
        },
      },
    });
    const ignore = (): void => undefined;
    await controller.start({
      onMessage: ignore,
      onStatus: ignore,
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onModelOptions: ignore,
      onThinking: ignore,
      onTool: ignore,
      onApproval: ignore,
      onExit: ignore,
    });
    try {
      controller.submit("say hello");
      await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThan(0);
      await expect
        .poll(
          () => readChatModelMemory(work).lastVendor ?? readChatModelMemory(at.env).lastVendor,
          {
            timeout: 20_000,
          },
        )
        .toBe("openai");
      expect(readChatModelMemory(work).lastVendor).toBe("openai");
      expect(readChatModelMemory(at.env).lastVendor).toBeUndefined();
    } finally {
      controller.stop();
    }
  }, 60_000);

  it("a Google account is passed over, because the chat can not run on it; a Gemini key is not", async () => {
    const both = await setup({ google: "oauth", groq: "apiKey" });
    const choice = await storedChatChoice([], both.env);
    expect(choice?.vendor).toBe("groq");
    expect(choice?.other).toBeUndefined();
    expect((await storedChatChoice([], (await setup({ google: "apiKey" })).env))?.vendor).toBe("google");
    const alone = await setup({ google: "oauth" });
    expect(await storedChatChoice([], alone.env)).toBeUndefined();
    const run = await chat(alone, ["hello"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("No model is connected");
    expect(run.err).not.toContain("--backend google");
  });

  it("a Vertex sign-in is used with a Google Cloud project; a Vertex API key never is, because no chat runs on it", async () => {
    const project = { GOOGLE_CLOUD_PROJECT: "project" };
    const chosen = async (kind: ConnectAuthMode, env: NodeJS.ProcessEnv) =>
      (await storedChatChoice([], (await setup({ vertex: kind }, env)).env))?.vendor;
    expect(await chosen("oauth", project)).toBe("vertex");
    expect(await chosen("oauth", {})).toBeUndefined();
    expect(await chosen("apiKey", project)).toBeUndefined();
  });

  it("passes over a Google account saved in providers.json as well, but not a key there", async () => {
    const at = await setup({});
    const saved = new OmegaProviderStore({ dir: at.home, env: at.env });
    const access = new RedactedSecret("placeholder-token", "test");
    await saved.addAccount({
      providerId: "google",
      label: "account",
      authMethod: "oauth",
      material: { kind: "oauth", access },
    });
    expect(await storedChatChoice([], at.env)).toBeUndefined();
    await saved.addAccount({
      providerId: "google",
      label: "key",
      authMethod: "api-key",
      material: { kind: "api-key", secret: access },
    });
    expect((await storedChatChoice([], at.env))?.vendor).toBe("google");
  });

  it("passes over a Google account saved by omega login --provider as well", async () => {
    const at = await setup({});
    saveProviderCredential({ provider: "google", accessToken: "placeholder-token", authMethod: "oauth_device", setActive: true }, at.env);
    expect(await storedChatChoice([], at.env)).toBeUndefined();
    saveProviderCredential({ provider: "google", accessToken: "placeholder-key", authMethod: "api_key", setActive: true }, at.env);
    expect((await storedChatChoice([], at.env))?.vendor).toBe("google");
  });

  it("the memory holds names only, and only of a provider that is saved", async () => {
    const at = await setup({ groq: "apiKey" });
    await rememberChatVendor(at.env, "openai");
    expect(readChatModelMemory(at.env)).toEqual({ envKeys: [], refusedEnvKeys: [] });
    await rememberChatVendor(at.env, "groq");
    expect(JSON.parse(readFileSync(path.join(at.home, "chat-model-choice.json"), "utf8"))).toEqual({
      lastVendor: "groq",
      envKeys: [],
      refusedEnvKeys: [],
    });
    writeFileSync(path.join(at.home, "chat-model-choice.json"), "{ not json");
    expect(readChatModelMemory(at.env)).toEqual({ envKeys: [], refusedEnvKeys: [] });
    expect((await storedChatChoice([], at.env))?.vendor).toBe("groq");
  });

  it("a key only in the environment, a named route, or nothing saved: no choice", async () => {
    const key = { OPENAI_API_KEY: "fake-env-key" };
    expect(await storedChatChoice([], (await setup({}, key)).env)).toBeUndefined();
    expect(await storedChatChoice([], (await setup({})).env)).toBeUndefined();
    const at = await setup({ groq: "apiKey" });
    for (const args of [["--backend", "echo"], ["--model", "echo"], ["--model=echo"], ["--demo"]]) {
      expect(chatRouteNamed(args, at.env), args.join(" ")).toBe(true);
      expect(await storedChatChoice(args, at.env), args.join(" ")).toBeUndefined();
    }
    expect(await storedChatChoice(["--backend=echo"], at.env)).toBeUndefined();
    expect(chatRouteNamed(["--backend=echo"], at.env)).toBe(true);
    expect(await storedChatChoice(["--backend=openai"], at.env)).toBeUndefined();
    expect(chatRouteNamed(["--backend=groq"], at.env)).toBe(true); // read like `--backend groq`
    expect(await storedChatChoice(["--backend=--groq"], at.env)).toBeUndefined(); // not a name, and no saved provider
    expect(await storedChatChoice([], { ...at.env, OMEGA_CHAT_LIVE: "1" })).toBeUndefined();
  });

  it("a Vertex credential that the managed settings leave out does not hide a saved provider", async () => {
    const at = await setup({ groq: "apiKey" });
    const rules = path.join(scratch, "rules-vertex.json");
    const account = { client_email: "v@p.iam.gserviceaccount.com", private_key: "fake", project_id: "p" };
    const env = { ...at.env, OMEGA_VERTEX_SA: JSON.stringify(account) };
    setManagedSettingsSystemPathForTests(rules);
    try {
      for (const [list, named] of [[["groq"], false], [["groq", "vertex"], true]] as const) {
        writeFileSync(rules, JSON.stringify({ auth: { allowedProviders: list } }));
        expect(chatRouteNamed([], env), list.join()).toBe(named);
        expect((await storedChatChoice([], env))?.vendor, list.join()).toBe(named ? undefined : "groq");
      }
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });

  it("the variable that wins over a saved key is the one the line names", async () => {
    const at = await setup({ openai: "apiKey" }, { OPENAI_API_KEY: "fake-env-key" });
    expect(storedChatChoiceLine((await storedChatChoice([], at.env))!, "gpt")).toBe(
      "Using OpenAI (gpt) with the key in OPENAI_API_KEY.",
    );
  });
});

describe("a saved key answers on every line-mode surface without a flag", () => {
  it("piped input, a prompt argument and --json reach the provider; one line on stderr says which", async () => {
    const at = await setup({ openai: "apiKey" });
    for (const run of [
      await chat(at, [], { piped: "hello\n" }),
      await chat(at, ["hello"]),
      await chat(at, ["--json", "hello"]),
    ]) {
      expect(run.code, run.out + run.err).toBe(0);
      expect(run.out).toContain("a real answer");
      expect(run.out).not.toContain("Echo:");
      expect(run.err).toMatch(/^omega: Using OpenAI \(\S+\) with your saved key\.$/mu);
      expect(run.out).not.toContain("Using OpenAI");
      expect(run.out + run.err).not.toContain("fake-openai-saved");
    }
    expect(asked.length).toBeGreaterThanOrEqual(3);
    expect(asked.every((entry) => entry.startsWith("Bearer fake-openai-saved "))).toBe(true);
  }, 60_000);

  it("--backend echo, --model echo and a saved echo stay offline, and say nothing about the saved key", async () => {
    const at = await setup({ openai: "apiKey" });
    for (const args of [
      ["--backend", "echo", "hello"],
      ["--model", "echo", "hello"],
      ["--backend=echo", "hello"],
      ["--model=echo", "hello"],
      ["--demo", "hello"],
    ]) {
      const run = await chat(at, args);
      expect(run.code, run.out).toBe(0);
      expect(run.out).toContain("Echo: hello");
      expect(run.err).not.toContain("Using OpenAI");
    }
    writeFileSync(path.join(at.home, "config.json"), '{"backend":"echo"}');
    expect((await chat(at, ["hello"])).out).toContain("Echo: hello");
    // A backend saved by `omega login` must not answer for the echo model or the demo either.
    writeFileSync(path.join(at.home, "config.json"), '{"backend":"openai"}');
    for (const args of [
      ["--model", "echo", "hello"],
      ["--demo", "hello"],
    ]) {
      expect((await chat(at, args)).out, args.join(" ")).toContain("Echo: hello");
    }
    expect(asked).toEqual([]);
  }, 60_000);

  it("a key that is only in the environment is not used: the refusal and the labelled echo name the command", async () => {
    const at = await setup({}, { OPENAI_API_KEY: "fake-env-key" });
    const once = await chat(at, ["hello"]);
    expect(once.code).toBe(1);
    expect(once.err).toContain("omega chat --backend openai");
    expect((await chat(at, [], { piped: "hello\n" })).out).toContain(
      "run `omega chat --backend openai` to use it.",
    );
    expect(asked).toEqual([]);
  }, 60_000);

  it("--model=x is read as --model x: the model named is the one asked, not the saved provider's default", async () => {
    const at = await setup({ openai: "apiKey", groq: "apiKey" });
    expect((await chat(at, ["--backend=openai", "--model=gpt-4o-mini", "hello"])).out).toContain(
      "a real answer",
    );
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((entry) => entry.includes('"model":"gpt-4o-mini"'))).toBe(true);
  }, 60_000);

  it("the provider used last is one that answered, not one that refused the key", async () => {
    const at = await setup({ openai: "apiKey", groq: "apiKey" });
    status = 401;
    await chat(at, ["--backend", "openai", "hello"]);
    expect(readChatModelMemory(at.env).lastVendor).toBeUndefined();
    status = 200;
    await chat(at, ["--backend", "openai", "hello"]);
    expect(readChatModelMemory(at.env).lastVendor).toBe("openai");
  }, 60_000);

  it("a chat that ran on echo is resumed on the saved key", async () => {
    const at = await setup({});
    const sessionStore = new InMemoryDurableRunStore();
    expect(
      (
        await chat(at, ["--session", "chat-old-echo", "--backend", "echo"], {
          piped: "first\n",
          sessionStore,
        })
      ).out,
    ).toContain("Echo: first");
    await new OmegaConnectStore({ dir: at.home }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("fake-openai-saved", "openai-test"),
      source: "manual",
    });
    const resumed = await chat(at, ["--session", "chat-old-echo"], {
      piped: "second\n",
      sessionStore,
    });
    expect(resumed.out).toContain("a real answer");
    expect(resumed.out).not.toContain("Echo: second");
  }, 60_000);

  it("a saved key the provider refuses fails with the way to sign in, never with an echo", async () => {
    status = 401;
    const at = await setup({ openai: "apiKey" });
    const run = await chat(at, ["hello"]);
    expect(run.code).toBe(1);
    expect(run.out + run.err).not.toContain("Echo:");
    expect(run.out + run.err).toMatch(/omega login openai/u);
    const piped = await chat(at, [], { piped: "hello\n" });
    expect(piped.out).not.toContain("Echo:");
    expect(piped.err).toContain("The provider refused your sign-in or key.");
  }, 60_000);

  it("the start result carries the line, so the choice is said once and only when nothing named a model", async () => {
    const at = await setup({ openai: "apiKey" });
    const io = {
      env: at.env,
      workspace: at.workspace,
      stdin: (async function* () {})(),
      isTty: false,
    };
    const plain = await resolveChatStartupRuntime([], io);
    const named = await resolveChatStartupRuntime(["--backend", "openai"], io);
    expect(plain.ok && plain.runtime.storedChoiceLine).toMatch(/^Using OpenAI /u);
    expect(plain.ok && plain.runtime.requestedBackend).toBe("openai");
    expect(named.ok && named.runtime.storedChoiceLine).toBeUndefined();
  });
});

describe("an endpoint the person added answers a plain chat when no provider is saved", () => {
  afterEach(() => setManagedSettingsSystemPathForTests(undefined));

  /** What `omega provider add --openai-compatible <address> --discover` writes, for each id. */
  function add(
    at: Setup,
    ids: readonly string[],
    auth: object = { none: true },
    dir = at.home,
  ): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "models.json"),
      JSON.stringify({
        version: 1,
        providers: Object.fromEntries(
          ids.map((id) => [id, { baseUrl, auth, defaultModel: "small.gguf" }]),
        ),
        models: ids.map((id) => ({ id: "small.gguf", provider: id })),
      }),
    );
  }

  it("answers a prompt and --json, and one line on stderr says which", async () => {
    const at = await setup({});
    add(at, ["local-4010"]);
    for (const args of [["hello"], ["--json", "hello"]] as const) {
      const run = await chat(at, args);
      expect(run.code, run.err).toBe(0);
      expect(run.out).toContain("a real answer");
      expect(run.err).toContain("Using local-4010 (small.gguf), the endpoint you added.");
    }
    expect(asked.every((request) => request.includes('"model":"small.gguf"'))).toBe(true);
  }, 60_000);

  it("lines from a pipe stay on the offline echo, as in 1.9.0, and stderr names the endpoint", async () => {
    const at = await setup({});
    add(at, ["local-4010"]);
    const run = await chat(at, [], { piped: "hello\n" });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Echo: hello");
    expect(run.out + run.err).toContain("omega chat --backend local-4010");
    expect(asked).toEqual([]);
    const named = await chat(at, ["--backend", "local-4010"], { piped: "hello\n" });
    expect(named.out).toContain("a real answer");
  }, 60_000);

  it("an id Omega knows, a yes to a key and a key store that can not be read choose no endpoint", async () => {
    const known = await setup({});
    add(known, ["groq"]);
    expect(await addedEndpointChoice([], known.env)).toBeUndefined();
    const at = await setup({});
    add(at, ["local-4010"]);
    const env = { ...at.env, OPENAI_API_KEY: "fake-key" };
    expect(await addedEndpointChoice([], env)).toMatchObject({ vendor: "local-4010" });
    rememberEnvKey(env, "OPENAI_API_KEY");
    expect(await addedEndpointChoice([], env)).toBeUndefined();
    const closed = await setup({});
    add(closed, ["local-4010"]);
    writeFileSync(path.join(closed.home, "connect.json"), "{ not json", { mode: 0o600 });
    expect(await addedEndpointChoice([], closed.env)).toBeUndefined();
  });

  it("a saved provider comes first, as before, and stays the one that is remembered", async () => {
    const at = await setup({ groq: "apiKey", xai: "apiKey" });
    add(at, ["local-4010"]);
    await rememberChatVendor(at.env, "groq");
    await rememberChatVendor(at.env, "local-4010");
    expect(await storedChatChoice([], at.env)).toMatchObject({ vendor: "groq", usedLast: true });
    expect(await addedEndpointChoice([], at.env)).toBeUndefined();
  });

  it("several: the first, then the one used last, and the line says how to change it", async () => {
    const at = await setup({});
    add(at, ["local-4010", "local-4020"]);
    const first = (await addedEndpointChoice([], at.env))!;
    expect(storedChatChoiceLine(first, "small.gguf")).toBe(
      "Using local-4010 (small.gguf), the first endpoint you added. To change it: /model in the chat, or start with --backend local-4020.",
    );
    await rememberChatVendor(at.env, "local-4020");
    expect(await addedEndpointChoice([], at.env)).toMatchObject({
      vendor: "local-4020",
      usedLast: true,
      other: "local-4010",
    });
  });

  it("the endpoint a one-line question named answers the next one that names none", async () => {
    const at = await setup({});
    add(at, ["local-4010", "local-4020"]);
    expect((await chat(at, ["--backend", "local-4020", "hello"])).code).toBe(0);
    const next = await chat(at, ["hello"]);
    expect(next.code, next.err).toBe(0);
    expect(next.err).toContain("Using local-4020 (small.gguf)");
  }, 60_000);

  it("an endpoint whose key is not set, and a named route, choose nothing", async () => {
    const at = await setup({});
    add(at, ["local-4010"], { env: "MY_ENDPOINT_KEY" });
    expect(await addedEndpointChoice([], at.env)).toBeUndefined();
    const withKey = { ...at.env, MY_ENDPOINT_KEY: "fake-key" };
    expect(await addedEndpointChoice([], withKey)).toMatchObject({ vendor: "local-4010" });
    expect(await addedEndpointChoice(["--backend=echo"], withKey)).toBeUndefined();
    expect(await addedEndpointChoice(["--model", "echo"], withKey)).toBeUndefined();
  });

  it("an endpoint from a project's own file is never chosen, also in a trusted folder", async () => {
    const at = await setup({});
    add(at, ["from-the-repository"], { none: true }, path.join(at.workspace, ".omega"));
    setModelRegistryProjectRoot(at.workspace);
    try {
      expect(await addedEndpointChoice([], at.env)).toBeUndefined();
      recordDirectoryTrustDecision({
        workspaceRoot: at.workspace,
        decision: "trusted",
        sessionId: "s1",
        env: at.env,
      });
      expect(await addedEndpointChoice([], at.env)).toBeUndefined();
    } finally {
      setModelRegistryProjectRoot(undefined);
    }
  });

  /** The rules of the company for this case. */
  function rules(at: Setup, settings: object): void {
    const policy = path.join(at.home, "managed.json");
    writeFileSync(policy, JSON.stringify(settings));
    setManagedSettingsSystemPathForTests(policy);
  }

  it.each([
    ["other providers only", { auth: { allowedProviders: ["anthropic"] } }],
    ["the endpoint", { auth: { allowedProviders: ["local-4010"] } }],
    ["the gateway only", { auth: { allowedProviders: ["gateway"] } }],
    ["a sign-in in the browser only", { auth: { allowedLoginMethods: ["oauth-browser"] } }],
    ["keys only", { auth: { allowedLoginMethods: ["api-key"] } }],
    ["custom endpoints only", { auth: { allowedLoginMethods: ["custom"] } }],
    ["no model of that name", { models: { denylist: ["small*"] } }],
    ["another model only", { models: { allowlist: ["gpt-*"] } }],
  ])(
    "rules that permit %s: it is chosen just when the start with its name is permitted",
    async (_rule, settings) => {
      for (const auth of [{ none: true }, { env: "MY_ENDPOINT_KEY" }]) {
        const at = await setup({}, { MY_ENDPOINT_KEY: "fake-key" });
        add(at, ["local-4010"], auth);
        rules(at, settings);
        const named = await chat(at, ["--backend", "local-4010", "hello"]);
        const refused = (named.out + named.err).includes("Blocked by managed settings");
        expect(named.code === 0, named.err).toBe(!refused);
        const chosen = (await addedEndpointChoice([], at.env))?.vendor;
        expect(chosen, JSON.stringify(auth)).toBe(refused ? undefined : "local-4010");
      }
    },
    120_000,
  );

  it("rules that permit other providers only: a chat goes on as if no endpoint was added", async () => {
    const at = await setup({}, { OPENAI_API_KEY: "fake-key" });
    add(at, ["local-4010"]);
    const question = () => envKeyToAsk(["--workspace", at.workspace], { env: at.env }, true);
    expect(await question()).toBeUndefined(); // the endpoint answers, so no key is asked about
    rules(at, { auth: { allowedProviders: ["openai"] } });
    expect(await question()).toEqual({ vendor: "openai", envVar: "OPENAI_API_KEY" });
    const piped = await chat(at, [], { piped: "hello\n" });
    expect(piped.out + piped.err).not.toContain("--backend local-4010");
    const run = await chat(at, ["hello"]);
    expect(run.code).toBe(1);
    expect(run.out + run.err).not.toContain("Blocked by managed settings");
    expect(asked).toEqual([]);
  }, 60_000);

  it("several endpoints: the first permitted one answers, also when another was used last", async () => {
    const at = await setup({});
    add(at, ["local-4010", "local-4020"]);
    await rememberChatVendor(at.env, "local-4020");
    rules(at, { auth: { allowedProviders: ["local-4010"] } });
    const only = { endpointModel: "small.gguf", usedLast: false };
    expect(await addedEndpointChoice([], at.env)).toEqual({ vendor: "local-4010", ...only });
    rules(at, { auth: { allowedProviders: ["local-4020"], forceOrgId: "org-1" } });
    expect(await addedEndpointChoice([], at.env)).toEqual({ vendor: "local-4020", ...only });
  });
});
