import { describe, expect, it } from "vitest";
import { explainAgentsMessage } from "./agents-cli-text.js";
import { failureField, modelProviderFailure, plainModelFailure } from "./model-provider-failure.js";
import { runModelFailure } from "./run-model-failure.js";

const failed = (id: string, status: number, body: unknown): string =>
  `Model provider ${id} failed: ${status} ${typeof body === "string" ? body : JSON.stringify(body)}`;

describe("modelProviderFailure", () => {
  it.each([
    [
      "a model that is gone",
      failed("openai:gpt-gone", 404, {
        error: {
          message: "The model `gpt-gone` does not exist or you do not have access to it.",
          code: "model_not_found",
        },
      }),
      "MODEL_NOT_FOUND",
      /^OpenAI has no model "gpt-gone", or this key may not use it \(404: .*\)\. Choose another model \(`omega models --provider openai` lists them\), then run again\.$/u,
    ],
    [
      "a local model that is not downloaded",
      failed("ollama:qwen3:4b", 404, { error: "model 'qwen3:4b' not found" }),
      "MODEL_NOT_FOUND",
      /`ollama pull qwen3:4b`/u,
    ],
    [
      "no credit",
      failed("openrouter:openai/gpt-4o", 402, {
        error: { message: "Insufficient credits. Add more.", code: 402 },
      }),
      "MODEL_OUT_OF_CREDIT",
      /^The OpenRouter account has no credit left \(402: Insufficient credits\. Add more\)\. Add credit/u,
    ],
    [
      "OpenAI's 429 for an empty account",
      failed("openai:gpt-5", 429, {
        error: {
          message: "You exceeded your current quota, please check your plan and billing details.",
          code: "insufficient_quota",
        },
      }),
      "MODEL_OUT_OF_CREDIT",
      /no credit left/u,
    ],
    [
      "a daily limit",
      failed("groq:llama", 429, {
        error: {
          message: "Rate limit reached for model `llama` on tokens per day (TPD): Limit 100000.",
        },
      }),
      "MODEL_QUOTA_REACHED",
      /Wait until the limit resets/u,
    ],
    [
      "a limit for a minute",
      failed("openai:gpt-5", 429, {
        error: { message: "Rate limit reached. Please try again in 2s." },
      }),
      "MODEL_RATE_LIMITED",
      /Wait a minute, then run again\.$/u,
    ],
    [
      "Google's 400 for a bad key, which is a list",
      failed("gemini:gemini-3.5-flash", 400, [
        {
          error: { code: 400, message: "Please pass a valid API key", status: "INVALID_ARGUMENT" },
        },
      ]),
      "MODEL_KEY_REFUSED",
      /refused the key \(400: Please pass a valid API key\)\. Set \w+ to a valid key/u,
    ],
    [
      "a model a ChatGPT account may not use",
      failed("openai:gpt-x", 400, {
        detail: "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.",
      }),
      "MODEL_NOT_ALLOWED",
      /^OpenAI does not offer the model "gpt-x" to this account/u,
    ],
    [
      "a model that is not served at this address",
      failed("openai:gpt-x", 400, {
        error: {
          message: "model is not accessible via the /chat/completions endpoint",
          code: "unsupported_api_for_model",
        },
      }),
      "MODEL_NOT_ALLOWED",
      /Choose another model/u,
    ],
    [
      "a model without tools",
      failed("ollama:gemma:2b", 400, {
        error: "registry.ollama.ai/library/gemma:2b does not support tools",
      }),
      "MODEL_WITHOUT_TOOLS",
      /^The model "gemma:2b" cannot use tools/u,
    ],
    [
      "another 400",
      failed("openai:gpt-5", 400, { error: { message: "Invalid value for a parameter." } }),
      "MODEL_REQUEST_REFUSED",
      /^OpenAI did not accept the request \(400: Invalid value for a parameter\)\./u,
    ],
    [
      "a page in place of JSON",
      failed("omega-gateway", 502, "<html><title>502 Bad Gateway</title></html>"),
      "MODEL_PROVIDER_ERROR",
      /^The model provider had an error of its own \(502\)\./u,
    ],
  ])("says the cause and the next step of %s", (_name, message, code, line) => {
    expect(modelProviderFailure(message)).toMatchObject({ code, detail: message });
    expect(plainModelFailure(message)).toMatch(line);
    expect(plainModelFailure(message)).not.toMatch(/[{}]|<html/u);
  });

  it("takes the vendor from --backend when the id names none", () => {
    expect(plainModelFailure(failed("gpt-gone", 404, {}), "openai")).toMatch(
      /^OpenAI has no model "gpt-gone"/u,
    );
  });

  it("leaves every other message alone", () => {
    for (const message of [
      "Omega stopped: 404",
      "Model provider x failed: fetch failed",
      "suite file not found: a.json",
    ]) {
      expect(modelProviderFailure(message)).toBeUndefined();
      expect(plainModelFailure(message)).toBe(message);
      expect(failureField([message])).toEqual({});
    }
  });
});

describe("runModelFailure", () => {
  const error = new Error(failed("openai:gpt-gone", 404, { error: { message: "gone" } }));

  it("adds the coded failure to standard output only for --json", () => {
    expect(runModelFailure(error, undefined, ["run"])?.stdout).toBeUndefined();
    expect(
      runModelFailure(error, undefined, ["run", "--json", "--events"])?.stdout,
    ).toBeUndefined();
    const line = runModelFailure(error, undefined, ["run", "--json"])!.stdout!;
    expect(JSON.parse(line)).toEqual({
      code: "MODEL_NOT_FOUND",
      cause: expect.any(String),
      next: expect.any(String),
      detail: error.message,
    });
  });

  it("keeps the line a network failure already has, and ignores other errors", () => {
    expect(
      runModelFailure(new TypeError("fetch failed"), "Could not reach x.", ["run", "--json"]),
    ).toMatchObject({
      line: "Could not reach x.",
      stdout: expect.stringContaining('"MODEL_UNREACHABLE"'),
    });
    expect(runModelFailure(new Error("no"), undefined, ["run"])).toBeUndefined();
  });
});

describe("explainAgentsMessage", () => {
  it("ends a refused command line with an example, under its first line", () => {
    const lines = explainAgentsMessage("--model is required; no paid default").line.split("\n");
    expect(lines[0]).toBe("--model is required; no paid default");
    expect(lines[1]).toMatch(
      /^Example: omega agents run "[^"]+" --model openai:\S+ --workspace \.$/u,
    );
  });

  it("names omega's own command and the spelling that works", () => {
    const { line } = explainAgentsMessage(
      'Model spec must be "echo" or "vendor:model" — got "openai/gpt-5". Run `agent-harness models` to see supported vendors.',
    );
    expect(line).toContain("`omega models`");
    expect(line).toContain("Did you mean --model openai:gpt-5?");
  });

  it("gives a provider failure its plain line and its code", () => {
    expect(explainAgentsMessage(failed("openai:gpt-gone", 404, {}))).toMatchObject({
      line: expect.stringContaining("OpenAI has no model"),
      failure: { code: "MODEL_NOT_FOUND" },
    });
  });
});
