import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AskedModel, askedModel, refusedModelAdvice } from "./refused-model-advice.js";
import { formatTuiTurnFailure } from "./tui/turn-failure-disposition.js";
import { renderFailedTurnOutput } from "./turn-output.js";

/** The managed settings of the machine; the file itself has to belong to root. */
const managed = vi.hoisted(() => ({ allowlist: undefined as readonly string[] | undefined }));
vi.mock("./managed-settings.js", async (original) => ({
  ...(await original<typeof import("./managed-settings.js")>()),
  loadManagedSettings: () => ({
    active: managed.allowlist !== undefined,
    settings: managed.allowlist === undefined ? {} : { models: { allowlist: managed.allowlist } },
  }),
}));
beforeEach(() => {
  managed.allowlist = undefined;
});

const asked = (provider: string, model = "nope-1", env: NodeJS.ProcessEnv = {}): AskedModel => ({
  model,
  provider,
  env,
});
const failed = (status: number, body: unknown): string =>
  `Model provider x failed: ${status} ${typeof body === "string" ? body : JSON.stringify(body)}`;

/** What each provider answers for a model it does not have, or not for this account. */
const REFUSED: readonly (readonly [
  provider: string,
  label: string,
  status: number,
  body: unknown,
])[] = [
  [
    "openai",
    "OpenAI",
    404,
    {
      error: {
        message: "The model `nope-1` does not exist or you do not have access to it.",
        type: "invalid_request_error",
        param: null,
        code: "model_not_found",
      },
    },
  ],
  [
    "openai",
    "OpenAI",
    403,
    {
      error: {
        message: "Project `p` does not have access to model `nope-1`",
        type: "invalid_request_error",
        param: null,
        code: "model_not_found",
      },
    },
  ],
  [
    "anthropic",
    "Anthropic (Claude)",
    404,
    { type: "error", error: { type: "not_found_error", message: "model: nope-1" } },
  ],
  [
    "google",
    "Google (Gemini)",
    404,
    [
      {
        error: {
          code: 404,
          message:
            "models/nope-1 is not found for API version v1main, or is not supported for generateContent.",
          status: "NOT_FOUND",
        },
      },
    ],
  ],
  [
    "openrouter",
    "OpenRouter",
    404,
    { error: { message: "No endpoints found for nope-1.", code: 404 } },
  ],
  [
    "moonshot",
    "Moonshot (Kimi)",
    404,
    {
      error: {
        message: "Not found the model nope-1 or Permission denied",
        type: "resource_not_found_error",
      },
    },
  ],
  [
    "zai",
    "Z.AI (GLM)",
    400,
    { error: { code: "1211", message: "Unknown Model, please check the model code." } },
  ],
  [
    "mistral",
    "Mistral",
    400,
    {
      object: "error",
      message: "Invalid model: nope-1",
      type: "invalid_model",
      param: null,
      code: "1500",
    },
  ],
  [
    "groq",
    "Groq",
    400,
    {
      error: {
        message: "The model `nope-1` has been decommissioned and is no longer supported.",
        type: "invalid_request_error",
        code: "model_decommissioned",
      },
    },
  ],
  [
    "my-server",
    "my-server",
    404,
    {
      error: {
        message: "The model `nope-1` does not exist.",
        type: "NotFoundError",
        param: "model",
        code: 404,
      },
    },
  ],
  ["lmstudio", "LM Studio (local)", 404, { error: "model 'nope-1' not found" }],
];

describe("a provider that refuses the model", () => {
  it.each(REFUSED)(
    "%s: names the model, %s and the way out (%i)",
    (provider, label, status, body) => {
      const advice = refusedModelAdvice(failed(status, body), asked(provider));
      expect(advice?.what).toBe(`${label} has no model "nope-1", or this account may not use it.`);
      expect(advice?.inChat).toBe(
        "Choose another with /model. `omega models` lists the ones Omega knows.",
      );
      expect(advice?.again).toContain("--model");
    },
  );

  it("names Omega's default when the model was the default before it", () => {
    const message = failed(404, {
      error: { message: "Not found the model", type: "resource_not_found_error" },
    });
    const advice = refusedModelAdvice(message, asked("moonshot", "kimi-k2-0711-preview"));
    expect(advice?.inChat).toContain("is now kimi-k3.1-pro: type /model kimi-k3.1-pro.");
    expect(advice?.again).toContain("with --model kimi-k3.1-pro.");
    managed.allowlist = ["kimi-k2-0711-preview"]; // the company does not allow the present default
    expect(
      refusedModelAdvice(message, asked("moonshot", "kimi-k2-0711-preview"))?.inChat,
    ).not.toContain("kimi-k3.1-pro");
  });

  it("names a model that a ChatGPT sign-in has, if the company allows it", () => {
    const advice = (model: string) =>
      refusedModelAdvice(
        failed(400, {
          detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
        }),
        asked("openai", model),
      );
    expect(advice("gpt-4o")).toEqual({
      what: "gpt-4o is not available with your ChatGPT sign-in.",
      inChat: "Type /model gpt-6-luna, or sign in with an OpenAI API key for gpt-4o.",
      again:
        "Run this command again with the model gpt-6-luna, or sign in with an OpenAI API key for gpt-4o.",
    });
    expect(advice("gpt-6-luna")?.inChat).toBe(
      "Choose another with /model, or sign in with an OpenAI API key for gpt-6-luna.",
    );
    managed.allowlist = ["gpt-4o"];
    expect(JSON.stringify(advice("gpt-4o"))).not.toContain("luna");
  });

  it("speaks of the person's own server at an address of their own, and of `ollama pull` for Ollama", () => {
    const message = failed(404, {
      error: { message: "model 'gpt-4o' not found", type: "not_found_error" },
    });
    const own = refusedModelAdvice(
      message,
      asked("openai", "gpt-4o", { OPENAI_BASE_URL: "http://127.0.0.1:4000/v1" }),
    );
    expect(own?.what).toBe(
      'Your model server has no model "gpt-4o", or this account may not use it.',
    );
    expect(own?.inChat).not.toContain("default");
    expect(refusedModelAdvice(message, asked("ollama", "qwen3:4b"))?.inChat).toContain(
      "`ollama pull qwen3:4b`",
    );
  });

  it.each([
    ["a wrong address (FastAPI)", failed(404, { detail: "Not Found" })],
    [
      "a wrong address (Anthropic)",
      failed(404, { type: "error", error: { type: "not_found_error", message: "Not Found" } }),
    ],
    [
      "a wrong address (OpenAI)",
      failed(404, {
        error: {
          message: "Invalid URL (POST /v1/v1/responses)",
          type: "invalid_request_error",
          code: null,
        },
      }),
    ],
    ["a wrong address (a web page)", failed(404, "<!doctype html><title>404</title>")],
    [
      "a wrong key",
      failed(401, { error: { message: "Incorrect API key provided", code: "invalid_api_key" } }),
    ],
    [
      "a rate limit",
      failed(429, {
        error: { message: "Rate limit reached for model `nope-1`", code: "rate_limit_exceeded" },
      }),
    ],
    [
      "a setting the model refuses",
      failed(400, {
        error: { message: "Unsupported parameter for this model", code: "unsupported_parameter" },
      }),
    ],
    [
      "a model without tools (OpenRouter)",
      failed(404, {
        error: {
          message: "No endpoints found that support tool use. Try another model.",
          code: 404,
        },
      }),
    ],
    ["no connection", "fetch failed"],
  ])("leaves %s to its own words", (_name, message) => {
    expect(refusedModelAdvice(message, asked("openai"))).toBeUndefined();
  });

  it("asks the provider in use for the names", () => {
    const provider = {
      id: "p",
      supports: ["text"],
      generate: async () => ({ content: "" }),
      route: { providerId: "xai", endpointId: "api", modelId: "grok-9" },
    };
    const named = { model: "typed", provider: "openai" };
    expect(askedModel(provider as never, named, {})).toEqual({
      model: "grok-9",
      provider: "xai",
      env: {},
    });
    expect(askedModel(undefined, named, {})).toEqual({ ...named, env: {} });
  });
});

describe("the same facts in line mode, one message and the full screen", () => {
  const PROVIDER_WORDS = "Not found the model or Permission denied";
  const message = failed(404, {
    error: { message: PROVIDER_WORDS, type: "resource_not_found_error" },
  });
  const WHAT = 'Moonshot (Kimi) has no model "nope-1", or this account may not use it.';

  function render(options: { isTty: boolean; oneShot?: boolean; json?: boolean; known?: boolean }) {
    const out: string[] = [];
    const err: string[] = [];
    renderFailedTurnOutput({
      io: {
        stdout: { write: (text: string) => (out.push(text), true) },
        stderr: { write: (text: string) => (err.push(text), true) },
        isTty: options.isTty,
      } as never,
      json: options.json === true,
      turn: 1,
      line: "hi",
      message,
      ...(options.known === false ? {} : { asked: asked("moonshot") }),
      ...(options.oneShot === true ? { oneShot: { backend: "moonshot", model: "nope-1" } } : {}),
    });
    const flat = (parts: readonly string[]) => parts.join("").replace(/\s+/gu, " ");
    return { raw: out.join(""), out: flat(out), err: flat(err) };
  }

  it("at a terminal", () => {
    const line = render({ isTty: true });
    expect(line.out).toContain(`Turn failed. ${WHAT} Choose another with /model.`);
    expect(line.out).not.toContain("Details withheld");
    const once = render({ isTty: true, oneShot: true });
    expect(once.out).toContain(
      `The message failed: ${WHAT} Fix: Run this command again with another --model.`,
    );
    const card = formatTuiTurnFailure(new Error(message), undefined, false, asked("moonshot"));
    expect(card).toContain(`${WHAT}\nFix: Choose another with /model.`);
    for (const text of [line.out, once.out, card]) expect(text).not.toContain(PROVIDER_WORDS);
  });

  it.each([{ oneShot: false }, { oneShot: true }])(
    "a script's stdout stays as it was, and stderr has the facts (%j)",
    ({ oneShot }) => {
      const now = render({ isTty: false, oneShot });
      expect(now.raw).toBe(render({ isTty: false, oneShot, known: false }).raw);
      expect(now.err).toContain(WHAT);
      expect(now.err).toContain("`omega models`");
      const json = { isTty: false, oneShot, json: true };
      expect(render(json).raw).toBe(render({ ...json, known: false }).raw);
    },
  );
});
