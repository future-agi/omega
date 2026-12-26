import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { resolveConnectBackend } from "../connect/backend.js";
import { forgetLocalServerProbes } from "../connect/local-server-probe.js";
import { modelsForKey } from "../connect/model-list-refresh.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { insteadOfDefault, rememberInsteadOfDefault } from "./default-model-notice.js";
import { accessEnd } from "./ended-access.js";
import { type UnnamedDefault, unnamedDefaultOf, withUnnamedDefault } from "./other-models.js";
import { resolveDefaultConnectBackend } from "./previous-default-model.js";
import { createDefaultModelWayOut } from "./refused-default.js";
import { askedModel } from "./refused-model-advice.js";
import { startModel } from "./start-default-model.js";

const NVIDIA = VENDOR_PROFILES.nvidia.defaultModel;
const SUPER = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const INKLING = "thinkingmachines/inkling-2-small";

// What the providers really answer (read 2026-12-25). The account of the first one is made up.
const NOT_OPEN = {
  status: 404,
  title: "Not Found",
  detail:
    "Function '84bf12ff-edbd-4435-baea-0fa6a7453d2e': Not found for account 'fixture-account'",
};
const GOOGLE_KEY = [
  {
    error: {
      code: 400,
      message: "API key not valid. Please pass a valid API key.",
      status: "INVALID_ARGUMENT",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
    },
  },
];
const GOOGLE_PROJECT = [
  {
    error: {
      code: 403,
      message: "Your project has been denied access. Please contact support.",
      status: "PERMISSION_DENIED",
    },
  },
];
const NO_OLLAMA_MODEL = {
  error: {
    message: "model 'llama3.3' not found",
    type: "not_found_error",
    param: null,
    code: null,
  },
};

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-refused-default-"));
  mkdirSync(path.join(home, "work"));
  env = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
  };
  forgetLocalServerProbes();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const failure = (model: string, status: number, body: unknown): Error =>
  new Error(
    `Model provider ${model} failed: ${status} ${typeof body === "string" ? body : JSON.stringify(body)}`,
  );

describe("the question after a refused default model", () => {
  const ask = async (
    vendor: ConnectVendor,
    status: number,
    body: unknown,
    more: Partial<UnnamedDefault> = {},
  ) => {
    const standard = VENDOR_PROFILES[vendor].defaultModel;
    const provider = withUnnamedDefault({ id: standard } as ModelProvider, {
      vendor,
      standard,
      signIn: false,
      listed: async () => undefined,
      ...more,
    });
    const asked = { model: standard, provider: vendor, env };
    const question = await createDefaultModelWayOut().refused(
      failure(standard, status, body),
      provider,
      asked,
    );
    return question && { ...question, choices: question.choices.map(({ label }) => label) };
  };

  it("offers models of the same provider when the model is what it refused", async () => {
    expect(await ask("nvidia", 404, NOT_OPEN)).toEqual({
      vendor: "nvidia",
      sentence: `Your NVIDIA key can't use ${NVIDIA}.`,
      short: "NVIDIA refused the model",
      choices: [`Go on with ${SUPER}`, `Go on with ${INKLING}`, expect.any(String), "Not now"],
    });
    const gone = `The model '${NVIDIA}' has reached its end of life on 2026-12-24T09:00:00Z and is no longer available.`;
    for (const [status, body] of [
      [404, "404 page not found"],
      [410, { status: 410, title: "Gone", detail: gone }],
    ] as const)
      expect((await ask("nvidia", status, body))?.sentence).toBe(
        `Your NVIDIA key can't use ${NVIDIA}.`,
      );
    const together = {
      error: {
        message: "Unable to access model m. Please visit https://api.together.ai/models",
        type: "invalid_request_error",
        code: "model_not_available",
      },
    };
    expect((await ask("together", 404, together))?.sentence).toMatch(
      /^Your Together AI key can't use /u,
    );
    // The same plain text from another provider can be a wrong address.
    expect(await ask("together", 404, "404 page not found")).toBeUndefined();
  });

  it("offers none when the key or the project is the reason, and the sentence about the key stands", async () => {
    const google = VENDOR_PROFILES.google.defaultModel;
    expect(await ask("google", 400, GOOGLE_KEY)).toBeUndefined();
    expect(accessEnd(failure(google, 400, GOOGLE_KEY).message)).toBe("refused");
    expect(await ask("google", 403, GOOGLE_PROJECT)).toBeUndefined();
    expect(accessEnd(failure(google, 403, GOOGLE_PROJECT).message)).toBe("no access");
    expect(await ask("nvidia", 401, { status: 401, title: "Unauthorized" })).toBeUndefined();
    expect(
      await ask("nvidia", 403, { status: 403, detail: "Authorization failed" }),
    ).toBeUndefined();
    expect(await ask("nvidia", 429, { detail: "Too Many Requests" })).toBeUndefined();
  });

  it("names the download for Ollama, and offers what is on the computer", async () => {
    const listed = async () => ["nomic-embed-text:latest", "qwen3:8b"];
    expect(await ask("ollama", 404, NO_OLLAMA_MODEL, { listed })).toMatchObject({
      sentence: 'Ollama has no model "llama3.3" yet. `ollama pull llama3.3` downloads it.',
      choices: ["Go on with qwen3:8b", "Not now"],
    });
    expect(await ask("ollama", 404, NO_OLLAMA_MODEL, { listed: async () => [] })).toBeUndefined();
  });

  it("offers only what the provider lists, the rules allow and costs no more", async () => {
    const both = await ask("nvidia", 404, NOT_OPEN, { listed: async () => [NVIDIA, INKLING] });
    expect(both?.choices).toEqual([`Go on with ${INKLING}`, "Not now"]);
    // A provider that no public list knows: its own list, the nearest in size and name first, and a word on the price.
    const listed = async () => ["Qwen/Qwen3-8B", "BAAI/bge-m3", "Qwen/Qwen2.5-72B-Instruct"];
    const own = await ask("siliconflow", 404, { message: "Model does not exist." }, { listed });
    expect(own?.choices).toEqual([
      "Go on with Qwen/Qwen3-8B (Omega does not know its price)",
      "Go on with Qwen/Qwen2.5-72B-Instruct (Omega does not know its price)",
      "Not now",
    ]);
    // Perplexity has only dearer ones.
    const unknown = { error: { message: "Invalid model", type: "invalid_model", code: 400 } };
    expect(await ask("perplexity", 400, unknown)).toBeUndefined();
  });
});

describe("a start on which nobody named a model", () => {
  const start = (vendor: ConnectVendor, fetchStub?: typeof fetch) =>
    resolveDefaultConnectBackend(
      { vendor, env, ...(fetchStub !== undefined ? { fetch: fetchStub } : {}) },
      () => {},
    );

  it("is known again by the provider that answers, for every provider with a key", async () => {
    const missed: string[] = [];
    Object.assign(env, {
      SNOWFLAKE_ACCOUNT: "acme-fixture",
      AZURE_OPENAI_RESOURCE: "acme-fixture",
    });
    for (const vendor of Object.keys(VENDOR_PROFILES) as ConnectVendor[]) {
      const { apiKeyEnv, defaultModel, keyless } = VENDOR_PROFILES[vendor];
      if (keyless === true || apiKeyEnv === undefined) continue;
      const started = await resolveDefaultConnectBackend(
        { vendor, env: { ...env, [apiKeyEnv]: "fixture-key" } },
        () => {},
      );
      if (!started.ok || unnamedDefaultOf(started.provider) === undefined) continue;
      const wayOut = createDefaultModelWayOut();
      const asked = askedModel(started.provider, { model: defaultModel, provider: vendor }, env);
      const refusal = failure(defaultModel, 404, { error: { code: "model_not_found" } });
      const question = await wayOut.refused(refusal, started.provider, asked);
      const [first] = question?.choices ?? [];
      if (first?.kind !== "go-on") continue;
      const taken = await resolveConnectBackend({
        vendor,
        model: first.model,
        env: { ...env, [apiKeyEnv]: "fixture-key" },
      });
      if (!taken.ok) missed.push(`${vendor}: ${taken.reason}`);
      else {
        const now = askedModel(taken.provider, { model: taken.model, provider: vendor }, env);
        if (wayOut.answered(now) === undefined)
          missed.push(`${vendor}: ${now.provider} ${now.model}`);
      }
    }
    expect(missed).toEqual([]);
  }, 60_000);

  it("stays on the model of a variable, also when another one was taken before", async () => {
    rememberInsteadOfDefault("ollama", "llama3.3", "mistral:7b", env);
    const local = (async () =>
      Response.json({
        models: ["qwen3:8b", "mistral:7b"].map((name) => ({ name, model: name })),
        data: ["qwen3:8b", "mistral:7b"].map((id) => ({ id })),
      })) as typeof fetch;
    expect(await start("ollama", local)).toMatchObject({ model: "mistral:7b" });
    env.OMEGA_OLLAMA_MODEL = "qwen3:8b";
    const named = await start("ollama", local);
    expect(named).toMatchObject({ model: "qwen3:8b" });
    expect(named.ok && unnamedDefaultOf(named.provider)).toBeUndefined();
  });

  it("sends a key to the provider's list only where the provider takes it that way", async () => {
    const asked: string[] = [];
    const list = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return Response.json({ data: [{ id: "a-model" }] });
    }) as typeof fetch;
    const key = "fixture-key";
    const at = (vendor: ConnectVendor, more: NodeJS.ProcessEnv = {}) =>
      modelsForKey(
        { vendor, key, baseUrl: VENDOR_PROFILES[vendor].baseUrl ?? "" },
        { ...env, OMEGA_MODELS_DEV_REFRESH: "", ...more },
        list,
      );
    expect(await at("nvidia")).toEqual(["a-model"]);
    expect(await at("openai", { OPENAI_BASE_URL: "http://localhost:4000/v1" })).toEqual([
      "a-model",
    ]);
    expect(await at("openai")).toEqual(["a-model"]);
    expect(asked).toEqual([
      "https://integrate.api.nvidia.com/v1/models",
      "http://localhost:4000/v1/models",
      "https://api.openai.com/v1/models",
    ]);
    asked.length = 0;
    await at("anthropic", { ANTHROPIC_BASE_URL: "http://localhost:4000" });
    for (const vendor of ["gitlab", "sarvam", "github-copilot", "azure"] as const) await at(vendor);
    await at("nvidia", { OMEGA_OFFLINE: "1" });
    expect(asked).toEqual([]);
  });
});

it("remembers the taken model also when its first request met a busy provider", async () => {
  const wayOut = createDefaultModelWayOut();
  const provider = withUnnamedDefault({ id: NVIDIA } as ModelProvider, {
    vendor: "nvidia",
    standard: NVIDIA,
    signIn: false,
    listed: async () => undefined,
  });
  const asked = (model: string) => ({ model, provider: "nvidia", env });
  const refusal = failure(NVIDIA, 404, NOT_OPEN);
  const first = await wayOut.refused(refusal, provider, asked(NVIDIA));
  expect(await wayOut.refused(refusal, provider, asked(NVIDIA))).toBe(first); // one failure, one question
  expect(
    await wayOut.refused(failure(SUPER, 503, "busy"), undefined, asked(SUPER)),
  ).toBeUndefined();
  expect(wayOut.answered(asked(SUPER))).toContain(SUPER);
  expect(insteadOfDefault("nvidia", NVIDIA, env)).toBe(SUPER);
  expect(wayOut.answered(asked(SUPER))).toBeUndefined(); // said once
});

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** `answers`: what the server says to a model it does not take; any other model answers. */
function serve(answers: Readonly<Record<string, () => Response>>, models: readonly string[] = []) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith("/models"))
      return Response.json({ data: models.map((id) => ({ id })) });
    const { model } = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    if (model === undefined) return new Response("{}", { status: 404 });
    const times = String(init?.body).split("message one").length - 1;
    if (times > 0) asked.push(`${model} ${times}`);
    return (
      answers[model]?.() ??
      new Response(
        `${chunk({ role: "assistant", content: "an answer" })}${chunk({}, "stop")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      )
    );
  }) as typeof fetch);
  return asked;
}
const notOpen = () => Response.json(NOT_OPEN, { status: 404 });

vi.mock("./unnamed-model.js", async (original) => ({
  ...(await original<typeof import("./unnamed-model.js")>()),
  personAtTerminal: (io: { readonly isTty?: boolean }) => io.isTty === true,
}));

async function chat(
  lines: readonly (string | (() => string))[],
  flags: readonly string[],
  isTty = true,
  sessionStore = new InMemoryDurableRunStore(),
) {
  const [out, err]: [string[], string[]] = [[], []];
  const left = [...lines];
  const code = await chatCommand(["--no-tui", "--trust-directory", "trusted", ...flags], {
    isTty,
    workspace: path.join(home, "work"),
    memory: new InMemoryMemoryStore(),
    sessionStore,
    env,
    sleep: async () => {},
    stdout: { write: (text: string) => (out.push(text), true) } as never,
    stderr: { write: (text: string) => (err.push(text), true) } as never,
    stdin: {
      async *[Symbol.asyncIterator]() {
        for (let line = left.shift(); line !== undefined; line = left.shift())
          yield `${typeof line === "string" ? line : line()}\n`;
      },
    } as never,
  });
  return { code, out: out.join(""), err: err.join("") };
}

describe("a line chat on a default model that the account can't use", () => {
  it("asks, sends the kept message once to the chosen model, and starts there the next time", async () => {
    env.NVIDIA_API_KEY = "fixture-nvidia";
    const asked = serve({ [NVIDIA]: notOpen });
    const first = await chat(["message one", "1", "/exit"], ["--backend", "nvidia"]);
    expect(first.out).toContain(
      `  Your NVIDIA key can't use ${NVIDIA}. Your message is kept.\n  1  Go on with ${SUPER}, and send your message\n`,
    );
    expect(first.out).not.toMatch(/fixture-account|message failed/u);
    expect(asked).toEqual([`${NVIDIA} 1`, `${SUPER} 1`]);
    expect(first.out).toContain(`New chats with NVIDIA start on ${SUPER} from now on.`);
    // Remembered for the provider, and not as a model that this project names.
    expect(startModel("nvidia", "apiKey", env)).toBe(SUPER);
    const config = path.join(home, "work", ".omega", "chat.json");
    expect(existsSync(config) ? readFileSync(config, "utf8") : "").not.toContain(SUPER);

    asked.length = 0;
    const second = await chat(["message one", "/exit"], ["--backend", "nvidia"]);
    expect(asked).toEqual([`${SUPER} 1`]);
    expect(second.out).not.toMatch(/can't use|New chats with/u);
    // A newer default is tried again.
    expect(insteadOfDefault("nvidia", "nvidia/another-default", env)).toBeUndefined();
  }, 90_000);

  it("offers the next one when the chosen model is refused too, and remembers none that did not answer", async () => {
    env.NVIDIA_API_KEY = "fixture-nvidia";
    const asked = serve({ [NVIDIA]: notOpen, [SUPER]: notOpen, [INKLING]: notOpen });
    const { out } = await chat(["message one", "1", "2", "/exit"], ["--backend", "nvidia"]);
    expect(out).toContain(`Your NVIDIA key can't use ${SUPER}. Your message is kept.`);
    expect(out.split(`  1  Go on with ${INKLING}`)).toHaveLength(2);
    expect(asked.slice(0, 2)).toEqual([`${NVIDIA} 1`, `${SUPER} 1`]);
    expect(asked[2]).not.toMatch(new RegExp(`^(?:${NVIDIA}|${SUPER}|${INKLING}) `, "u"));
    expect(asked).toHaveLength(3);
  }, 60_000);

  it("asks for a model of the provider's own list by its whole name", async () => {
    env.SILICONFLOW_API_KEY = "fixture-siliconflow";
    delete env.OMEGA_MODELS_DEV_REFRESH; // the list of a provider is asked for
    const standard = VENDOR_PROFILES.siliconflow.defaultModel;
    const missing = () => Response.json({ message: "Model does not exist." }, { status: 404 });
    const asked = serve({ [standard]: missing }, [
      standard,
      "openai/gpt-oss-120b",
      "Qwen/Qwen3-8B",
    ]);
    const { out } = await chat(["message one", "2", "/exit"], ["--backend", "siliconflow"]);
    expect(out).toContain(
      "  1  Go on with Qwen/Qwen3-8B (Omega does not know its price), and send your message\n",
    );
    expect(asked).toEqual([`${standard} 1`, "openai/gpt-oss-120b 1"]);
    expect(startModel("siliconflow", "apiKey", env)).toBe("openai/gpt-oss-120b");
  }, 60_000);

  it("asks nothing about a model that the person named, and nothing after Not now", async () => {
    env.NVIDIA_API_KEY = "fixture-nvidia";
    let asked = serve({ [NVIDIA]: notOpen });
    for (const named of [["--model", NVIDIA], []]) {
      if (named.length === 0) env.OMEGA_NVIDIA_MODEL = NVIDIA;
      const { out } = await chat(["message one", "/exit"], ["--backend", "nvidia", ...named]);
      expect(out.replace(/\s+/gu, " ")).toContain(
        `has no model "${NVIDIA}", or this account may not use it. Choose another with /model.`,
      );
      expect(out).not.toMatch(/Go on with|Type a number/u);
    }
    delete env.OMEGA_NVIDIA_MODEL;
    asked = serve({ [NVIDIA]: notOpen });
    await chat(["message one", "4", "/exit"], ["--backend", "nvidia"]);
    expect(asked).toEqual([`${NVIDIA} 1`]);
    expect(startModel("nvidia", "apiKey", env)).toBe(NVIDIA);
  }, 90_000);

  it("speaks of the key, not of a model, when Google refuses the key or the project", async () => {
    env.GEMINI_API_KEY = "fixture-google";
    const google = VENDOR_PROFILES.google.defaultModel;
    for (const [status, body, words] of [
      [400, GOOGLE_KEY, "Google does not accept the key in GEMINI_API_KEY."],
      [403, GOOGLE_PROJECT, "Google gives the key in GEMINI_API_KEY no access"],
    ] as const) {
      serve({ [google]: () => Response.json(body, { status }) });
      const { out } = await chat(["message one", "/exit"], ["--backend", "google"]);
      expect(out).toContain(words);
      expect(out).not.toContain("Go on with gemini");
    }
  }, 90_000);

  it("offers the models on the computer when Ollama came up after the chat", async () => {
    let up = false;
    const asked: string[] = [];
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!up) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      const url = String(input instanceof Request ? input.url : input);
      if (/\/(?:api\/tags|models)$/u.test(url))
        return Response.json({
          models: [{ name: "qwen3:8b", model: "qwen3:8b" }],
          data: [{ id: "qwen3:8b" }],
        });
      const { model } = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      if (model === undefined) return new Response("{}", { status: 404 });
      if (String(init?.body).includes("message one")) asked.push(model);
      return model === "llama3.3"
        ? Response.json(NO_OLLAMA_MODEL, { status: 404 })
        : new Response(
            `${chunk({ role: "assistant", content: "local answer" })}${chunk({}, "stop")}data: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
    }) as typeof fetch);
    // The person starts Ollama once the chat stands.
    const startsIt = () => {
      up = true;
      return "message one";
    };
    const { out } = await chat([startsIt, "1", "/exit"], ["--backend", "ollama"]);
    expect(out).toContain(
      'Ollama has no model "llama3.3" yet. `ollama pull llama3.3` downloads it.',
    );
    expect(asked).toEqual(["llama3.3", "qwen3:8b"]);
  }, 60_000);
});

describe("a script on a default model that the account can't use", () => {
  it("names the way out and changes nothing", async () => {
    env.NVIDIA_API_KEY = "fixture-nvidia";
    writeFileSync(path.join(home, "work", "a.txt"), "a");
    for (const flags of [
      ["-p", "message one"],
      ["-p", "message one", "--json"],
    ]) {
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const asked = serve({ [NVIDIA]: notOpen });
      const { code, out, err } = await chat([], ["--backend", "nvidia", ...flags], false);
      const said = err + stderr.mock.calls.map(([text]) => String(text)).join("");
      stderr.mockRestore();
      expect(code).not.toBe(0);
      expect(asked).toEqual([`${NVIDIA} 1`]);
      expect(said).toContain(`--model ${SUPER}`);
      expect(out + said).not.toContain("Type a number");
    }
    expect(startModel("nvidia", "apiKey", env)).toBe(NVIDIA);
  }, 60_000);

  const OLD = "kimi-k2-0711-preview";
  it.each([
    ["nvidia", [], NVIDIA, SUPER],
    ["nvidia", ["--json"], NVIDIA, SUPER],
    // A model that was the default once, which the script still names.
    ["moonshot", ["--model", OLD], OLD, VENDOR_PROFILES.moonshot.defaultModel],
  ])(
    "the command that opens its session again goes on there: %s %j",
    async (backend, flags, refused, next) => {
      env[`${backend.toUpperCase()}_API_KEY`] = "fixture-key";
      const asked = serve({ [refused]: notOpen });
      const sessions = new InMemoryDurableRunStore();
      const first = await chat(
        [],
        ["--backend", backend, ...flags, "-p", "message one"],
        false,
        sessions,
      );
      expect(first.code).not.toBe(0);
      const command = flags.includes("--json")
        ? (
            JSON.parse(first.out.trim().split("\n").at(-1)!) as {
              recovery: { session: { resume: string } };
            }
          ).recovery.session.resume
        : /After the fix, `([^`]+)` reopens it/u.exec(first.out)?.[1];
      expect(command).toMatch(/^omega chat --session chat-\S+ --backend \S+ --model \S+$/u);

      const typed = command!.split(" ").slice(2);
      const second = await chat([], [...typed, "-p", "go on"], false, sessions);
      expect(second.code).toBe(0);
      expect(asked).toEqual([`${refused} 1`, `${next} 1`]); // the second request holds the message that was not answered
      expect(second.out).toContain("an answer");
    },
    60_000,
  );
});
