import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildOneShotTurnFailure,
  classifyOneShotTurnFailure,
  formatOneShotTurnFailure,
  oneShotFailureContext,
  oneShotFailureDetail
} from "./one-shot-turn-failure.js";
import { requestedChatBackend } from "./requested-backend.js";
import { withoutQuotedText } from "./auth-error-hint.js";

const OLLAMA_404 =
  'Model provider nosuchmodel failed: 404 {"error":{"message":"model \'nosuchmodel\' not found","type":"not_found_error","param":null,"code":null}}\n';
const OPENAI_401 =
  'Model provider gpt-4o-mini failed: 401 {\n  "error": {\n    "message": "Incorrect API key provided: sk-test-****real.",\n    "type": "invalid_request_error",\n    "code": "invalid_api_key"\n  }\n}';

describe("one-shot turn failure", () => {
  it("names no home folder in what a script prints; a person in the chat reads the path as it is", () => {
    const message = "Model provider m failed: cannot read /home/operator/app/ca.pem";
    expect(buildOneShotTurnFailure({ message, model: "m1" }).cause.detail).toBe("cannot read ~/app/ca.pem");
    expect(oneShotFailureDetail(message)).toBe("cannot read /home/operator/app/ca.pem");
  });

  it("reads the provider's own words out of the error body", () => {
    expect(oneShotFailureDetail(OLLAMA_404)).toBe("404 model 'nosuchmodel' not found");
    expect(oneShotFailureDetail(OPENAI_401)).toBe("401 Incorrect API key provided: sk-test-****real.");
    expect(oneShotFailureDetail("fetch failed")).toBe("fetch failed");
    expect(oneShotFailureDetail("Model provider x failed: socket hang up")).toBe("socket hang up");
  });

  it("reads the provider's own words out of a long error body too", () => {
    const long = JSON.stringify({ request: "word ".repeat(20_000), error: { message: "The request is too long." } });
    expect(oneShotFailureDetail(`Model provider m failed: 400 ${long}`)).toBe("400 The request is too long.");
    expect(oneShotFailureDetail(`Model provider m failed: 400 [${long}] Try a shorter one.`)).toBe("400 The request is too long. (Try a shorter one.)");
    expect(oneShotFailureDetail(`Model provider m failed: 400 ${long} Try a shorter one.`)).toBe("400 The request is too long. (Try a shorter one.)");
  });

  it("reads any long error text without a wait", () => {
    const before = process.cpuUsage();
    const detail = oneShotFailureDetail(`Model provider m failed: ${"500 { ".repeat(30_000)}`);
    const used = process.cpuUsage(before);
    expect(detail.startsWith("500 { 500 {")).toBe(true);
    expect((used.user + used.system) / 1000).toBeLessThan(1_500);
  });

  it("names the cause of a failed turn without a wait, whatever the text holds", () => {
    const text = `Model provider m failed: 401 ${"\\".repeat(100_000)} Incorrect API key provided`;
    const before = process.cpuUsage();
    const cause = classifyOneShotTurnFailure(text);
    const used = process.cpuUsage(before);
    expect(cause).toBe("credential");
    expect((used.user + used.system) / 1000).toBeLessThan(1_500);
  });

  it("leaves out what an error text only quotes, however it is escaped", () => {
    for (const quote of ['"', '\\"', '\\\\\\"'])
      expect(withoutQuotedText(`400 {${quote}input${quote}: "billing", ${quote}code${quote}: 1}`)).toBe(`400 {, ${quote}code${quote}: 1}`);
  });

  it("reads the words of the vendors that put them elsewhere, never raw JSON", () => {
    const detail = (reply: string): string => oneShotFailureDetail(`Model provider m failed: ${reply}`);
    expect(detail('400 [{\n  "error": {\n    "code": 400,\n    "message": "Please pass a valid API key",\n    "status": "INVALID_ARGUMENT"\n  }\n}\n]')).toBe("400 Please pass a valid API key");
    expect(detail('401 {"detail":"Invalid API Key"}\n')).toBe("401 Invalid API Key");
    expect(detail('401 {"errors":[{"code":"10009","title":"Authentication failed","detail":"Could not understand the provided credentials."}]}')).toBe("401 Could not understand the provided credentials.");
    expect(detail('402 {"error":{"message":"Insufficient credits","code":402}} OpenRouter credits are exhausted: add credits, then send the request again.')).toBe(
      "402 Insufficient credits (OpenRouter credits are exhausted: add credits, then send the request again.)"
    );
    // No words to read, or more than one reply: the line as it came.
    expect(detail('500 {"code":7}')).toBe('500 {"code":7}');
    expect(detail('500 {"message":"a"} then 429 {"message":"b"}')).toBe('500 {"message":"a"} then 429 {"message":"b"}');
  });

  it("calls a retired model a missing model", () => {
    const groq = "Model provider m failed: 400 The model `llama3-8b-8192` has been decommissioned and is no longer supported.";
    const nvidia = `Model provider m failed: 410 {"type":"about:blank","title":"Gone","status":410,"detail":"The model 'meta/llama-3.3-70b-instruct' has reached its end of life on 2026-08-26T09:00:00Z and is no longer available."}`;
    for (const message of [groq, nvidia]) {
      expect(buildOneShotTurnFailure({ message, backend: "nvidia", model: "m" })).toMatchObject({ cause: { kind: "model-not-found" }, next: ["omega models"] });
    }
  });

  it("classifies the cause", () => {
    expect(classifyOneShotTurnFailure(OLLAMA_404)).toBe("model-not-found");
    expect(classifyOneShotTurnFailure(OPENAI_401)).toBe("credential");
    expect(classifyOneShotTurnFailure("fetch failed")).toBe("unreachable");
    expect(classifyOneShotTurnFailure("429 Too Many Requests")).toBe("rate-limit");
    expect(classifyOneShotTurnFailure("insufficient_quota")).toBe("quota");
    expect(classifyOneShotTurnFailure("something else")).toBe("other");
  });

  it("calls a model the account cannot use a model problem, not a rate limit, even behind a 503", () => {
    const message = 'Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}';
    expect(classifyOneShotTurnFailure(message)).toBe("model-not-found");
    const failure = buildOneShotTurnFailure({ message, backend: "openai", model: "example-model" });
    expect(failure.fix).toContain('"example-model" is not available on this account');
    expect(failure.fix).toContain("check that the account's plan includes it");
    expect(failure.fix).not.toMatch(/wait a minute|rate-limiting/iu);
    expect(failure.next).toEqual(["omega models"]);
  });

  it.each([
    ['Model provider m failed: 500 {"error":{"message":"The server had an error"}}', "The fault is at openai"],
    ["Model provider m failed: 502 <html><head><title>502 Bad Gateway</title></head></html>", "The fault is at openai"],
    ['Model provider m failed: 403 {"error":{"message":"No access"}}', 'openai does not let this account use "m"'],
    ["Model provider m stream interrupted after 10 event(s) (1828 bytes) (responses).", "The connection ended before the answer was complete"],
    ["Model provider m Responses stream terminated at EOF before response.completed.", "The connection ended before the answer was complete"],
    ["The model returned no user-visible content during turn 1.", "The model sent back an empty answer"],
    ['Model provider m failed: 400 {"error":{"message":"At most 512 tools"}}', "Fix the cause above"],
    ["the tool gave up after 500 ms", "Fix the cause above"],
  ])("gives a next step of its own for %s", (message, fix) => {
    const failure = buildOneShotTurnFailure({ message, backend: "openai", model: "m", sessionId: "chat-abc" });
    expect(failure.fix).toContain(fix);
    expect(failure.cause.kind).toBe("other");
  });

  it("does not print an HTML error page", () => {
    expect(oneShotFailureDetail("Model provider m failed: 502 <html><head><title>502 Bad Gateway</title></head></html>")).toBe("502 with a web page in place of an answer");
  });

  it("names a fix that works from the shell, and never the session's /retry recovery", () => {
    const cases = [
      { message: OLLAMA_404, backend: "ollama", model: "nosuchmodel", fix: "ollama pull nosuchmodel" },
      { message: OPENAI_401, backend: "openai", model: "gpt-4o-mini", fix: "omega login openai --api-key" },
      { message: "fetch failed", backend: "ollama", model: "qwen2.5:3b", fix: "ollama serve" },
      { message: "404 model not found", backend: "openai", model: "gpt-9", fix: "omega models" }
    ];
    for (const entry of cases) {
      const failure = buildOneShotTurnFailure({ ...entry, sessionId: "chat-abc" });
      expect(failure.fix).toContain(entry.fix);
      expect(failure.next[0]).toBe(entry.fix);
      const text = `${formatOneShotTurnFailure(failure)}\n${JSON.stringify(failure)}`;
      expect(text).not.toMatch(/still alive|session is alive|\/retry|recoverable/u);
      expect(text).not.toContain("echo");
    }
  });

  it("says what to do when the model, or the server it runs on, takes no tools", () => {
    const ollama = 'Model provider gemma3:1b failed: 400 {"error":{"message":"registry.ollama.ai/library/gemma3:1b does not support tools","type":"invalid_request_error"}}';
    expect(buildOneShotTurnFailure({ message: ollama, backend: "ollama", model: "gemma3:1b" })).toMatchObject({ cause: { kind: "other" }, next: ["ollama pull qwen3:4b"] });
    const vllm = 'Model provider q failed: 400 {"error":{"message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"}}';
    expect(buildOneShotTurnFailure({ message: vllm, backend: "local-8000", model: "q" }).fix).toContain("Start the server again with tool calls on (vLLM: --enable-auto-tool-choice");
  });

  it("asks a person who signed in with an account to sign in again, not for an API key", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-one-shot-sign-in-"));
    const stored = (authMode: string, source: string) => ({ authMode, source, secret: "placeholder-value" });
    try {
      writeFileSync(path.join(home, "connect.json"), JSON.stringify({ version: 1, credentials: {
        xai: { vendor: "xai", ...stored("oauth", "login") },
        google: { vendor: "google", ...stored("oauth", "reuse") },
        openai: { vendor: "openai", ...stored("apiKey", "login") }
      } }), { encoding: "utf8", mode: 0o600 });
      const failure = (backend: string, keys: NodeJS.ProcessEnv = {}) => buildOneShotTurnFailure({
        ...oneShotFailureContext(["--backend", backend], "m", "chat-1", "chat-1", { OMEGA_HOME: home, ...keys }),
        message: "401 Provided authentication token is expired. Please try signing in again."
      });
      expect(failure("xai").fix).toBe("xai no longer accepts your sign-in. Sign in again with `omega login xai --oauth`, then run this command again.");
      expect(failure("xai").next[0]).toBe("omega login xai --oauth");
      expect(failure("google").next[0]).toBe("omega login google --reuse");
      expect(failure("openai").next[0]).toBe("omega login openai --api-key");
      expect(failure("mistral").next[0]).toBe("omega login mistral --api-key");
      // The chat sends the Google key once the person said yes to it, not the account beside it: that key was refused.
      writeFileSync(path.join(home, "chat-model-choice.json"), JSON.stringify({ envKeys: ["GEMINI_API_KEY"] }));
      expect(failure("google").next[0]).toBe("omega login google --reuse");
      expect(failure("google", { GEMINI_API_KEY: "asked-key" }).next[0]).toBe("omega login google --api-key");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names the key, not the sign-in, when the launch sent the key to the OpenAI API", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-one-shot-openai-route-"));
    const account = (vendor: string) => ({ vendor, authMode: "oauth", source: "login", secret: "placeholder-value" });
    try {
      writeFileSync(path.join(home, "connect.json"), JSON.stringify({ version: 1, credentials: {
        openai: account("openai"),
        "openai-chatgpt": account("openai-chatgpt"),
        huggingface: account("huggingface")
      } }), { encoding: "utf8", mode: 0o600 });
      const next = (...args: string[]) => buildOneShotTurnFailure({
        ...oneShotFailureContext(args, "m", "chat-1", "chat-1", { OMEGA_HOME: home }),
        message: OPENAI_401
      }).next[0];
      for (const model of ["openai/gpt-4o-mini", "OpenAI/gpt-4o-mini", "gpt/gpt-4o-mini", "codex/gpt-4o-mini"]) {
        expect(next("--backend", "openai", "--model", model), model).toBe("omega login openai --api-key");
      }
      expect(next("--model", "openai/gpt-4o-mini")).toBe("omega login openai --api-key");
      for (const model of ["gpt-5.6-terra", "openai/codex/gpt-5.6-terra"]) {
        expect(next("--backend", "openai", "--model", model), model).toBe("omega login openai --oauth");
      }
      expect(next("--backend", "openai")).toBe("omega login openai --oauth");
      expect(next("--backend", "openai-chatgpt", "--model", "openai/gpt-4o-mini")).toBe("omega login openai-chatgpt --oauth");
      expect(next("--backend", "huggingface", "--model", "openai/gpt-oss-120b")).toBe("omega login huggingface --oauth");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("points to the saved session only when the message was saved, with a resume command for the same model", () => {
    const saved = buildOneShotTurnFailure({
      message: OLLAMA_404,
      backend: "ollama",
      model: "nosuchmodel",
      sessionId: "chat-abc",
      resume: "omega chat --session chat-abc --backend ollama --model nosuchmodel"
    });
    expect(saved.session).toEqual({ id: "chat-abc", resume: "omega chat --session chat-abc --backend ollama --model nosuchmodel" });
    expect(saved.next.at(-1)).toBe("omega chat --session chat-abc --backend ollama --model nosuchmodel");
    expect(formatOneShotTurnFailure(saved)).toContain(
      "The message is saved in session chat-abc. After the fix, `omega chat --session chat-abc --backend ollama --model nosuchmodel` reopens it."
    );
    // A bare `omega chat --continue` reopens the session on the configured default backend (often echo): never suggested.
    expect(JSON.stringify(saved)).not.toContain("--continue");
    // A one-shot launch has no session to type a slash command into: the output names shell commands only.
    expect(`${formatOneShotTurnFailure(saved)}\n${JSON.stringify(saved)}`).not.toContain("/retry");
    const unsaved = buildOneShotTurnFailure({ message: OLLAMA_404, backend: "ollama", model: "nosuchmodel" });
    expect(unsaved.session).toBeUndefined();
    expect(unsaved.next.some((command) => command.startsWith("omega chat"))).toBe(false);
    expect(formatOneShotTurnFailure(unsaved)).toContain("The message was not saved.");
    expect(oneShotFailureContext(["--backend", "ollama"], "m", "chat-1", "chat-ephemeral-x")).toEqual({ backend: "ollama", model: "m" });
    expect(oneShotFailureContext(["--backend", "ollama", "--model", "qwen2.5:3b"], "qwen2.5:3b", "chat-1", "chat-1")).toEqual({
      backend: "ollama",
      model: "qwen2.5:3b",
      sessionId: "chat-1",
      resume: "omega chat --session chat-1 --backend ollama --model qwen2.5:3b"
    });
    expect(oneShotFailureContext(["--model", "openai/gpt-4o-mini"], "openai/gpt-4o-mini", "chat-2", "chat-2").resume).toBe(
      "omega chat --session chat-2 --model openai/gpt-4o-mini"
    );
    expect(oneShotFailureContext(["--backend", "custom", "--model", "my model's"], "m", "chat-3", "chat-3").resume).toBe(
      `omega chat --session chat-3 --backend custom --model "my model's"`
    );
  });

  it("names the model the backend was asked for: --model ollama/<m> sends <m>, so the fix pulls <m>", () => {
    // It said `ollama pull ollama/nosuchmodel` while the server had been asked for `nosuchmodel`.
    const context = oneShotFailureContext(["--model", "ollama/nosuchmodel"], "ollama/nosuchmodel", "chat-4", "chat-4");
    expect(context).toMatchObject({ backend: "ollama", model: "nosuchmodel", resume: "omega chat --session chat-4 --model ollama/nosuchmodel" });
    const failure = buildOneShotTurnFailure({ message: OLLAMA_404, ...context });
    expect(failure.fix).toContain("`ollama pull nosuchmodel`");
    expect(failure.next[0]).toBe("ollama pull nosuchmodel");
    expect(JSON.stringify(failure)).not.toContain("pull ollama/");
    // With --backend the id is the backend's own: an OpenRouter model id keeps its vendor segment.
    expect(oneShotFailureContext(["--backend", "openrouter", "--model", "openai/gpt-4o-mini"], "openai/gpt-4o-mini", "c", "c").model).toBe("openai/gpt-4o-mini");
    // A slash that names no backend is part of the id.
    expect(oneShotFailureContext(["--model", "meta-llama/llama-3"], "meta-llama/llama-3", "c", "c").model).toBe("meta-llama/llama-3");
  });

  it("takes the requested backend from --backend or from a <vendor>/<model> route", () => {
    expect(requestedChatBackend(["--backend", "ollama", "--model", "x"])).toBe("ollama");
    expect(requestedChatBackend(["--model", "openai/gpt-4o-mini"])).toBe("openai");
    expect(requestedChatBackend(["--model", "meta-llama/llama-3"])).toBeUndefined();
    expect(requestedChatBackend(["--model", "gpt-4o-mini"])).toBeUndefined();
    expect(requestedChatBackend([])).toBeUndefined();
  });
});

describe("a reply that quotes the model or the person", () => {
  it.each([
    ["billing", String.raw`Model provider m failed: 400 {"error":{"message":"Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"<function=write_file>{\"path\":\"src/billing/invoice.ts\"}</function>"}}`],
    ["401", String.raw`Model provider m failed: 400 {"error":{"message":"Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"<function=write_file>{\"content\":\"res.status(401).send(Unauthorized)\"}</function>"}}`],
    ["the person's words", 'Model provider m failed: 422 {"detail":[{"type":"string_type","loc":["body","messages"],"msg":"Input should be a valid string","input":"fix the billing page, it returns 401 unauthorized"}]}']
  ])("is not judged by what it quotes: %s", (_words, message) => {
    expect(classifyOneShotTurnFailure(message)).toBe("other");
  });

  it("still names an account that waiting does not help", () => {
    const reply = 'Model provider m failed: 429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-3.1-pro Please retry in 34.07s.","status":"RESOURCE_EXHAUSTED"}}]';
    expect(classifyOneShotTurnFailure(reply)).toBe("quota");
  });
});

describe("a refused account without a 401", () => {
  const noPlan = "GitHub gives this account no access to Copilot (403 at /copilot_internal/v2/token). Start a Copilot plan at https://github.com/settings/copilot, or run `omega login github-copilot --oauth` with an account that has one.";
  const plainToken = "Model provider gpt-4o failed: 400 bad request: Authorization header is badly formatted";
  const forbidden = 'Model provider openai/gpt-oss-20b failed: 403 {"error":{"message":"Forbidden","type":"invalid_request_error","param":null,"code":null}}';

  it("sends an account without Copilot to a plan or another account", () => {
    const failure = buildOneShotTurnFailure({ message: noPlan, backend: "github-copilot", model: "gpt-4o", signIn: "omega login github-copilot --oauth" });
    expect(failure.cause.detail).toContain("no access to Copilot");
    expect(failure.fix).toContain("Start a Copilot plan for this GitHub account");
    expect(failure.next).toEqual(["omega login github-copilot --oauth"]);
  });

  it("names the token that Copilot refused, and the sign-in, for Copilot only", () => {
    const failure = buildOneShotTurnFailure({ message: plainToken, backend: "github-copilot", model: "gpt-4o" });
    expect(failure.cause.kind).toBe("credential");
    expect(failure.fix).toContain("github-copilot refused this token (GITHUB_TOKEN, or a stored one)");
    expect(failure.next).toEqual(["omega login github-copilot --oauth"]);
  });

  it("does not send another provider's person to Copilot", () => {
    const failure = buildOneShotTurnFailure({ message: "Model provider m failed: 400 Authorization header is badly formatted", backend: "groq", model: "m" });
    expect(failure.fix).toContain("groq refused the key");
    expect(JSON.stringify(failure)).not.toContain("opilot");
  });

  it("names the key when the provider says only Forbidden", () => {
    for (const message of [forbidden, "Model provider m failed: 403 Forbidden"]) {
      const failure = buildOneShotTurnFailure({ message, backend: "doubleword", model: "openai/gpt-oss-20b" });
      expect(failure.fix).toContain("The key may be wrong, or it may not use \"openai/gpt-oss-20b\"");
      expect(failure.next).toEqual(["omega login doubleword --api-key"]);
    }
    // Another sentence beside it is the reason: the key is not blamed.
    const region = 'Model provider m failed: 403 {"statusCode":403,"error":"Forbidden","message":"Your organization blocked this region"}';
    expect(buildOneShotTurnFailure({ message: region, backend: "doubleword", model: "m" }).fix).not.toContain("The key may be wrong");
    const noModel = 'Model provider m failed: 403 {"error":{"message":"You do not have access to this model","code":"forbidden"}}';
    expect(buildOneShotTurnFailure({ message: noModel, backend: "doubleword", model: "m" }).fix).toContain("does not let this account use");
  });
});

it("sends a plan that reached its limit to waiting or another provider, not to buying credit", () => {
  const failure = buildOneShotTurnFailure({ message: 'Model provider m failed: 429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}', backend: "openai", model: "m" });
  expect(failure.cause.kind).toBe("quota");
  expect(failure.fix).toContain("The plan of the openai account has reached its usage limit. Wait until it resets");
  expect(failure.fix).not.toContain("credit");
});

it("shows a large damaged reply at once", () => {
  const started = performance.now();
  expect(oneShotFailureDetail(`Model provider m failed: 403 ${"403 { ".repeat(40_000)}`)).toMatch(/^403 403 \{ 403 \{/u);
  expect(performance.now() - started).toBeLessThan(5_000);
}, 120_000);
