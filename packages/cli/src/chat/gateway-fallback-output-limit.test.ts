/**
 * `omega chat` on a gateway of the person's own with no model named sends the small model before
 * {@link GATEWAY_FALLBACK_MODEL} while OpenAI still has it. Omega's own limits (65,536 for a single prompt, 32,768 for a
 * piped session) are more than that model writes, the gateway passes them on, and OpenAI refuses the message. The
 * stand-in gateway below refuses them with OpenAI's text.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import {
  GATEWAY_FALLBACK_MODEL,
  GATEWAY_PREVIOUS_FALLBACK_MAX_OUTPUT_TOKENS,
} from "./gateway-billed-cost.js";

const MODEL_WRITES_AT_MOST = 16_384;
const GATEWAY_KEY = ["sk", "agentcc", "fallback", "limit", "fixture", "12345678"].join("-");
const scratch = mkdtempSync(path.join(tmpdir(), "omega-gateway-fallback-limit-"));
const PREVIOUS = "openai/gpt-4o-mini";
beforeAll(
  () =>
    void vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-12-23T12:00:00Z"),
      shouldAdvanceTime: true,
    }),
);
afterAll(() => {
  vi.useRealTimers();
  rmSync(scratch, { recursive: true, force: true });
});

interface SentRequest {
  readonly model?: string;
  readonly max_tokens?: number;
  readonly stream?: boolean;
  readonly tools?: readonly unknown[];
  readonly reasoning_effort?: string;
}

async function chat(
  args: readonly string[],
  options: {
    readonly env?: Record<string, string>;
    readonly signedIn?: boolean;
    readonly piped?: string;
  } = {},
) {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const workspace = path.join(home, "workspace");
  mkdirSync(workspace);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_NO_UPDATE_CHECK: "1",
    ...options.env,
  };
  if (options.signedIn !== false) {
    saveGatewayAuth(
      {
        gatewayUrl: "http://127.0.0.1:1",
        authMode: "api_key",
        accessToken: "test-token",
        user: { id: "u1", email: "a@example.com", name: "Test" },
        org: { id: "o1", name: "Example", plan: "free" },
      },
      env,
    );
  }
  const sent: SentRequest[] = [];
  const gateway = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as SentRequest;
    sent.push(body);
    if ((body.max_tokens ?? 0) > MODEL_WRITES_AT_MOST) {
      const message = `max_tokens is too large: ${body.max_tokens}. This model supports at most ${MODEL_WRITES_AT_MOST} completion tokens, whereas you provided ${body.max_tokens}.`;
      return Response.json(
        {
          error: {
            message,
            type: "invalid_request_error",
            param: "max_tokens",
            code: "invalid_value",
          },
        },
        { status: 400 },
      );
    }
    const answer = { role: "assistant", content: "hi there" };
    if (body.stream !== true) {
      return Response.json({
        id: "g1",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: answer, finish_reason: "stop" }],
      });
    }
    const chunk = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: "g1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    return new Response(`${chunk(answer, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  const output: string[] = [];
  const write = { write: (value: string) => (output.push(value), true) };
  const code = await chatCommand(args, {
    stdout: write,
    stderr: write,
    ...(options.piped !== undefined
      ? {
          stdin: (async function* () {
            yield options.piped!;
          })(),
        }
      : {}),
    isTty: false,
    color: false,
    env,
    workspace,
    fetch: gateway,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
  });
  return { code, sent, output: output.join("") };
}

describe("the output limit of the gateway's fallback model before this one", () => {
  it("is the one of the model it belongs to", () => {
    expect(GATEWAY_PREVIOUS_FALLBACK_MAX_OUTPUT_TOKENS).toBe(MODEL_WRITES_AT_MOST);
    // The present one writes 128,000 tokens, more than Omega asks for. A new model here needs a look at its page.
    expect(GATEWAY_FALLBACK_MODEL).toBe("openai/gpt-6-luna");
  });

  it.each([
    ["one prompt", ["--model", PREVIOUS, "say hi"], {}],
    ["one prompt with --json", ["--json", "--model", PREVIOUS, "say hi"], {}],
    ["a piped session", ["--no-tui", "--model", PREVIOUS], { piped: "say hi\n" }],
    [
      "a gateway key instead of a sign-in",
      ["--backend", "gateway", "--model", PREVIOUS, "say hi"],
      {
        signedIn: false,
        env: { AGENTCC_API_KEY: GATEWAY_KEY, AGENTCC_BASE_URL: "http://127.0.0.1:1/v1" },
      },
    ],
  ] as const)(
    "is kept to in every request of %s, and the person gets the answer",
    async (_name, args, options) => {
      const { code, sent, output } = await chat(args, options);
      expect(code, output).toBe(0);
      expect(output).toContain("hi there");
      expect(sent.length).toBeGreaterThan(0);
      for (const request of sent) {
        expect(request.model).toBe(PREVIOUS);
        expect(request.max_tokens).toBeLessThanOrEqual(MODEL_WRITES_AT_MOST);
      }
      expect(Math.max(...sent.map((request) => request.max_tokens ?? 0))).toBe(
        MODEL_WRITES_AT_MOST,
      );
    },
    60_000,
  );

  it.each([
    ["--max-output-tokens", ["--model", PREVIOUS, "--max-output-tokens", "20000", "say hi"], {}],
    [
      "OMEGA_MAX_OUTPUT_TOKENS",
      ["--model", PREVIOUS, "say hi"],
      { OMEGA_MAX_OUTPUT_TOKENS: "20000" },
    ],
  ] as const)(
    "does not change a limit set with %s: the refusal is shown",
    async (_name, args, env) => {
      const { code, sent, output } = await chat(args, { env });
      expect(code).toBe(1);
      expect(sent[0]?.max_tokens).toBe(20_000);
      expect(output).toContain("max_tokens is too large: 20000");
    },
    60_000,
  );

  it("is not put on another model", async () => {
    const { sent } = await chat(["--model", "deepseek/deepseek-v4.1-flash", "say hi"]);
    expect(sent[0]?.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(sent[0]?.max_tokens).toBeGreaterThan(MODEL_WRITES_AT_MOST);
  }, 60_000);
});

describe("GPT-6 Luna on Chat Completions, where OpenAI takes its tools only with reasoning off", () => {
  const CHAT_MODE = { OMEGA_OPENAI_API_MODE: "chat" };

  it("is asked with reasoning off when OMEGA_OPENAI_API_MODE=chat sends the chat there", async () => {
    const { sent } = await chat(["--model", GATEWAY_FALLBACK_MODEL, "say hi"], { env: CHAT_MODE });
    const withTools = sent.filter((request) => (request.tools?.length ?? 0) > 0);
    expect(withTools.length).toBeGreaterThan(0);
    for (const request of withTools) expect(request.reasoning_effort).toBe("none");
  }, 60_000);

  it("leaves other models as they were", async () => {
    const { sent } = await chat(["--model", "deepseek/deepseek-v4.1-flash", "say hi"], {
      env: CHAT_MODE,
    });
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) expect(request.reasoning_effort).toBeUndefined();
  }, 60_000);
});
