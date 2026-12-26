import { describe, expect, it, vi } from "vitest";
import { ModelRequestTooLargeError } from "@omega/core";
import { createChatHardBudgetController } from "../hard-budget.js";
import { turnFailureHeadline } from "./notify-policy.js";
import { formatTuiRenderCrash, formatTuiStartupException, formatTuiTurnError } from "./turn-error-copy.js";

const SECRET = "sk-ant-turn-copy-secret-424242";

describe("a message that --max-budget-usd stopped", () => {
  const priced = { providerId: "anthropic", model: "claude-sonnet-4-6" };
  const refusal = (act: (cap: ReturnType<typeof createChatHardBudgetController>) => void, pricing = priced): unknown => {
    const cap = createChatHardBudgetController({ budgetUsd: 0.05, getContext: () => pricing });
    act(cap);
    try {
      cap.beforeCall(pricing);
    } catch (error) {
      return error;
    }
    throw new Error("the cap refused nothing");
  };

  it("says that the cap is reached, what was spent and how to go on", () => {
    const error = refusal((cap) =>
      cap.recordCall({ usage: { inputTokens: 100_000, outputTokens: 2_000 } } as never, priced),
    );
    const text = formatTuiTurnError(new Error("run failed", { cause: error }));
    expect(text).toBe(
      [
        "Message stopped: this chat has reached its spend cap.",
        "Spent $0.33 of the $0.05 set with --max-budget-usd. No more model calls are made in this chat.",
        "To go on: close this chat and start it again as you did before, with --continue and a new --max-budget-usd <amount>. The new cap counts from zero.",
        "[TUI-TURN-001]",
      ].join("\n"),
    );
    expect(turnFailureHeadline(text)).toContain("reached its spend cap");
  });

  it("points at /model when the chosen model has no known price", () => {
    const text = formatTuiTurnError(refusal(() => {}, { providerId: "acme", model: "acme-1" }));
    expect(text).toContain("cannot price this model");
    expect(text).toContain("The call was not made.");
    expect(text).toContain("/model");
  });

  it("does not offer /model once an answer came without a cost", () => {
    const text = formatTuiTurnError(refusal((cap) => cap.recordCall(undefined, priced)));
    expect(text).toContain("cannot count what this model costs");
    expect(text).not.toContain("/model");
    expect(text).toContain("with --continue and without --max-budget-usd");
  });
});

describe("formatTuiTurnError", () => {
  it("a 401 names the credential failure and points at /login", () => {
    const text = formatTuiTurnError(new Error("401 Unauthorized: invalid api key"));
    expect(text).toContain("[TUI-TURN-001]");
    expect(text).toContain("rejected the current credential");
    expect(text).toContain("/login");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("an entitlement refusal names the policy next step and redacted provider reason", () => {
    const text = formatTuiTurnError(new Error(
      '403 {"error":{"message":"Enterprise license does not include this route; Bearer sk-ant-tui-entitlement-424242","request":{"prompt":"do not show this"}}}',
    ));
    expect(text).toContain("your account is not allowed to use this model or route");
    expect(text).toContain("check your plan or workspace admin policy");
    expect(text).toContain("Provider reason: Enterprise license does not include this route; Bearer [redacted]");
    expect(text).not.toContain("sk-ant-tui-entitlement-424242");
    expect(text).not.toContain("do not show this");
    expect(text).not.toContain("Details withheld.");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("an unknown model names the miss and points at /model", () => {
    const text = formatTuiTurnError(new Error('Unknown model "gpt-9" for provider "openai"'));
    expect(text).toContain("that model isn't available");
    expect(text).toContain("/model");
    expect(text).toContain("omega models");
    expect(text).toContain("gpt-9");
  });

  it("a sandbox denial names the block and points at /sandbox", () => {
    const text = formatTuiTurnError(new Error("denied by sandbox: rm is not permitted"));
    expect(text).toContain("the sandbox blocked this action");
    expect(text).toContain("/sandbox");
    expect(text).toContain("/mode");
    expect(text).toContain("rm is not permitted");
  });

  it("an EPERM / operation-not-permitted failure is the same sandbox class", () => {
    const text = formatTuiTurnError(new Error("EPERM: operation not permitted, unlink 'secret.key'"));
    expect(text).toContain("the sandbox blocked this action");
    expect(text).toContain("/sandbox");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("a model-not-found provider miss still points at /model", () => {
    const text = formatTuiTurnError(new Error("model not found: claude-opus-9"));
    expect(text).toContain("that model isn't available");
    expect(text).toContain("/model");
    expect(text).toContain("claude-opus-9");
  });

  it("a context-length refusal offers compaction and recovery commands", () => {
    const text = formatTuiTurnError(new ModelRequestTooLargeError({
      providerId: "fixture",
      reason: "context_length",
      bytes: 1_000_000,
      tokens: 200_000,
      limitTokens: 180_000,
      status: 400
    }));
    expect(text).toContain("the model context is full");
    expect(text).toContain("/compact");
    expect(text).toContain("/rewind");
    expect(text).toContain("/new");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("classifies a provider context-length refusal even without the typed error", () => {
    const text = formatTuiTurnError(new Error("400 context_length_exceeded: prompt is too long"));
    expect(text).toContain("the model context is full");
    expect(text).toContain("/compact");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("a network failure keeps the line-mode fix (check the connection)", () => {
    const text = formatTuiTurnError(new Error("fetch failed: connect ECONNREFUSED 1.2.3.4:443"));
    expect(text).toContain("couldn't reach the AI provider");
    expect(text).toContain("check your internet connection");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("shows typed provider allowance evidence in the TUI error card", () => {
    const error = Object.assign(new Error("429 Too Many Requests"), {
      rateLimit: {
        limitRequests: 100,
        remainingRequests: 7,
        limitTokens: 10000,
        remainingTokens: 250,
        resetAtMs: Date.parse("2026-10-08T10:02:00Z")
      }
    });
    const text = formatTuiTurnError(error);
    expect(text).toContain("7 of 100 requests remaining");
    expect(text).toContain("250 of 10000 tokens remaining");
    expect(text).toContain("reset at 2026-10-08T10:02:00.000Z");
  });

  it("shows a structured status diagnosis for an unknown custom-provider failure", () => {
    const error = Object.assign(new Error(
      'Model provider custom failed: 404 {"error":"route not found","api_key":"fixture-secret"}'
    ), { status: 404 });
    const text = formatTuiTurnError(error);
    expect(text).toContain("Diagnosis: route=custom · status=HTTP 404 · cause=model_or_endpoint_not_found · next=check the model name and base URL");
    expect(text).toContain("Details withheld.");
    expect(text).not.toContain("route not found");
    expect(text).not.toContain("fixture-secret");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it.each([429, 503, 400])("shows the provider's own sentence for a %i", (status) => {
    const reply = { error: { message: "Too many requests for this model", type: "limit" } };
    const lines = formatTuiTurnError(
      new Error(`Model provider x failed: ${status} ${JSON.stringify(reply)}`)
    ).split("\n");
    const at = lines.indexOf("Provider: Too many requests for this model");
    expect(lines[at - 1]).toMatch(/^(?:Fix: |Use \/model )/u);
    expect(lines[at + 1]).toMatch(/^Diagnosis: /u);
  });

  it("uses typed HTTP status metadata when a custom provider omits it from the message", () => {
    const error = Object.assign(new Error("custom provider rejected the request"), { statusCode: 429 });
    const text = formatTuiTurnError(error);
    expect(text).toContain("route=unknown · status=HTTP 429 · cause=rate_limit");
    expect(text).toContain("next=wait for the provider to recover, then resend");
  });

  it("keeps a custom endpoint route useful without exposing URL credentials or paths", () => {
    const error = Object.assign(new Error(
      "Model provider https://user:secret@example.test/v1/private failed: 401 unauthorized"
    ), { status: 401 });
    const text = formatTuiTurnError(error);
    expect(text).toContain("route=https://[redacted]@example.test");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("/v1/private");
  });

  it("a deterministic certificate failure names trust-store setup without exposing the endpoint", () => {
    const text = formatTuiTurnError(new Error("fetch failed: SELF_SIGNED_CERT_IN_CHAIN at https://secret.example.test"));
    expect(text).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(text).toContain("system trust store");
    expect(text).toContain("NODE_EXTRA_CA_CERTS");
    expect(text).toContain("resend");
    expect(text).toContain("[TUI-TURN-001]");
    expect(text).not.toContain("secret.example.test");
  });

  it("classifies Node fetch certificate failures from the nested cause for turn and startup copy", () => {
    const cause = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const error = new TypeError("fetch failed", { cause });
    const turn = formatTuiTurnError(error);
    const startup = formatTuiStartupException(error);
    expect(turn).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(startup).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(turn).toContain("NODE_EXTRA_CA_CERTS");
    expect(startup).toContain("NODE_EXTRA_CA_CERTS");
  });

  it("withholds raw turn details, including credentials and local paths", () => {
    const text = formatTuiTurnError(new Error(
      `upstream refused: Bearer ${SECRET} at /Users/alice/.omega/connect.json`
    ));
    expect(text).toContain("Details withheld.");
    expect(text).not.toContain("upstream refused");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("/Users/alice/.omega/connect.json");
    expect(text).toContain("[TUI-TURN-001]");
  });

  // BLOCKER 3 (tui-release-200): the shipped screen showed the raw exception class name as the
  // headline — "adversarialverificationexhaustederror: adversarial verification rejected the final
  // solution after 3 repair retries: ...". The old regex only stripped the two literal labels
  // `Error:` and `UnknownError:`; any other `Error` subclass leaked its class name verbatim. Uses a
  // plain `Error` with `.name` overridden (rather than importing the real exception class) so this
  // stays a pure copy-formatting test with no dependency on @omega/core's exception surface.
  it("never shows an internal exception class name as the headline", () => {
    const error = new Error(
      "Adversarial verification rejected the final solution after 3 repair retries: it counted lines, not tokens"
    );
    error.name = "AdversarialVerificationExhaustedError";
    const text = formatTuiTurnError(error);
    expect(text.toLowerCase()).not.toContain("adversarialverificationexhaustederror");
    expect(text).toContain("it counted lines, not tokens");
    expect(text).toContain("[TUI-TURN-001]");
  });

  // TUI-RR F14 — where a posture still fails closed on exhaustion (an isolated executed-spec
  // verifier), the work the agent did BEFORE the rejection is still on disk. "Message failed" read as
  // "nothing happened"; the copy must say what the check did and where the changes are.
  it("says an independent check stopped the answer and that earlier changes are still in place", () => {
    const error = new Error(
      "Adversarial verification rejected the final solution after 1 repair retry: the new branch has no test"
    );
    error.name = "AdversarialVerificationExhaustedError";
    const text = formatTuiTurnError(error);
    expect(text).toContain("an independent check rejected the final answer after 1 repair attempt");
    expect(text).toContain("still in place");
    expect(text).toContain("/diff");
    expect(text).toContain("the new branch has no test");
    expect(text).not.toContain("Message failed");
    expect(text).toContain("[TUI-TURN-001]");
  });
});

// X-6 (c) — "startup failures say what happened and what to do". Everything thrown while the session
// is being built used to render safeTuiError's one-size tail ("Check the connection and
// configuration, then retry"), which names neither the cause nor an action.
describe("formatTuiStartupException", () => {
  const cases: readonly (readonly [string, string, string, string])[] = [
    ["a missing credential", "setup required: no api key for openrouter", "no usable credential", "omega auth login"],
    ["a permission denial", "EACCES: permission denied, open '/x/.omega/sessions.db'", "OS refused access", "permissions on this folder"],
    ["a full disk", "ENOSPC: no space left on device, write", "no free disk space", "free some disk space"],
    ["a missing path", "ENOENT: no such file or directory, open '/gone/config.json'", "is missing", "omega setup"],
    ["a busy port", "listen EADDRINUSE: address already in use :::8796", "already taken by another process", "close the other omega process"],
    ["a broken config", "Unexpected end of JSON input", "configuration could not be read", "config.json"],
    ["a network failure", "fetch failed: connect ECONNREFUSED 1.2.3.4:443", "couldn't reach the network", "check your internet connection"],
    ["a certificate verification failure", "unable to get local issuer certificate", "could not verify the selected provider endpoint's TLS certificate", "NODE_EXTRA_CA_CERTS"],
    ["a missing selected endpoint", "The gateway backend needs an OpenAI-compatible endpoint", "no endpoint is selected", "OMEGA_MODEL_BASE_URL"],
    ["an unknown model", "unknown model provider: gpt-9", "that model isn't available", "/model"],
  ];

  for (const [label, raw, headline, fix] of cases) {
    it(`${label} names the cause and one next step`, () => {
      const text = formatTuiStartupException(new Error(raw));
      expect(text).toContain(headline);
      expect(text).toContain(fix);
      expect(text).toContain("[TUI-STARTUP-002]");
      expect(text).not.toContain("Check the connection and configuration, then retry.");
    });
  }

  it("an unrecognised cause admits it instead of inventing a diagnosis", () => {
    const text = formatTuiStartupException(new Error("kernel panic in the flux capacitor"));
    expect(text).toContain("not one omega recognises");
    expect(text).toContain("/debug");
    expect(text).toContain("kernel panic in the flux capacitor");
  });

  it("still redacts credentials and local credential paths out of the details line", () => {
    const text = formatTuiStartupException(new Error(
      `boot failed: Bearer ${SECRET} reading /Users/alice/.omega/connect.json`
    ));
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("/Users/alice/.omega/connect.json");
    expect(text).toContain("[TUI-STARTUP-002]");
  });
});

// Audit: a render crash used to fall into `finally { exitProcess(0) }` — a vanished UI reporting
// success. This is the copy stderr + the crash-boundary card show instead.
describe("formatTuiRenderCrash", () => {
  it("says what happened and what to do, with the stable code", () => {
    const text = formatTuiRenderCrash(new Error("Cannot read properties of undefined (reading 'map')"));
    expect(text).toContain("internal error");
    // The UI that would take a slash command has just exited, so the step starts from the shell.
    expect(text).toContain("run `omega chat --no-tui` and type /bug there");
    expect(text).toContain("Cannot read properties of undefined");
    expect(text).toContain("[TUI-CRASH-001]");
  });

  it("redacts secrets and never headlines an internal exception class name", () => {
    const error = new Error(`upstream said Bearer ${SECRET}`);
    error.name = "InkRenderError";
    const text = formatTuiRenderCrash(error);
    expect(text).not.toContain(SECRET);
    expect(text.toLowerCase()).not.toContain("inkrendererror");
    expect(text).toContain("[TUI-CRASH-001]");
  });

  it("accepts an already-redacted detail string (the boundary's state) without mangling it", () => {
    const text = formatTuiRenderCrash("kaboom while painting");
    expect(text).toContain("kaboom while painting");
    expect(text).toContain("[TUI-CRASH-001]");
  });
});

describe("a model server of this computer that is not running", () => {
  const refusedAt = (address: string, port: number): TypeError => new TypeError("fetch failed", {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), { code: "ECONNREFUSED", syscall: "connect", address, port })
  });

  it("is named with its address and how to start it", () => {
    for (const [address, shown] of [["127.0.0.1", "127.0.0.1:11434"], ["::1", "[::1]:11434"]] as const) {
      expect(formatTuiTurnError(refusedAt(address, 11434))).toBe([
        "Message failed: couldn't reach the AI provider.",
        `Fix: nothing is listening at ${shown} (connection refused). Start your model server there (for Ollama: \`ollama serve\`), then resend.`,
        "[TUI-TURN-001]"
      ].join("\n"));
    }
  });

  it("is not named when the address is a proxy's: the proxy and its variables are", () => {
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(name, undefined);
    // The first Node 22 that reads the variables.
    const node = Object.getOwnPropertyDescriptor(process.versions, "node")!;
    Object.defineProperty(process.versions, "node", { ...node, value: "22.21.0" });
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTPS_PROXY", "http://user:secret@localhost:8080");
    const shown = (): string => formatTuiTurnError(refusedAt("127.0.0.1", 8080));
    expect(shown()).toBe([
      "Message failed: couldn't reach the AI provider.",
      "Fix: the proxy at 127.0.0.1:8080 does not answer (connection refused); HTTPS_PROXY names it. Start the proxy, or correct HTTPS_PROXY, then resend.",
      "[TUI-TURN-001]"
    ].join("\n"));
    vi.stubEnv("http_proxy", "http://127.0.0.1:8080");
    expect(shown()).toContain("HTTPS_PROXY and http_proxy name it. Start the proxy, or correct HTTPS_PROXY and http_proxy, then");
    // Another address of this computer is a model server's, as is this one while Node does not use the proxy.
    expect(formatTuiTurnError(refusedAt("127.0.0.1", 11434))).toContain("Start your model server");
    vi.stubEnv("NODE_USE_ENV_PROXY", undefined);
    expect(shown()).toContain("Start your model server");
    Object.defineProperty(process.versions, "node", node);
    vi.unstubAllEnvs();
  });

  it("is not guessed for an address elsewhere", () => {
    expect(formatTuiTurnError(refusedAt("192.0.2.7", 443))).toContain("Fix: check your internet connection, or start your local model server, and resend.");
  });
});

describe("a reply longer than the detail line", () => {
  it.each([
    [
      "Google's free-tier limit",
      'Model provider gemini-3.5-flash-lite failed: 429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10, model: gemini-3.5-flash-lite Please retry in 36.2s.","status":"RESOURCE_EXHAUSTED"}}]',
      "rate-limiting"
    ],
    [
      "Google's model outside the free tier",
      'Model provider gemini-3.1-pro failed: 429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-3.1-pro Please retry in 34.07s.","status":"RESOURCE_EXHAUSTED"}}]',
      "out of credit"
    ],
    [
      "Google's daily limit",
      'Model provider gemini-3.5-flash failed: 429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.5-flash Please retry in 34.07s.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}]}}]',
      "out of credit"
    ],
    [
      "Alibaba Cloud's unpaid account",
      'Model provider qwen3.8-plus failed: 400 {"error":{"message":"Access denied, please make sure your account is in good standing. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#overdue-payment","id":"00000000-0000-0000-0000-000000000000","type":"Arrearage","code":"Arrearage"}}',
      "out of credit"
    ]
  ])("reads %s to its end", (_name, message, words) => {
    expect(message.length).toBeGreaterThan(240);
    expect(formatTuiTurnError(new Error(message))).toContain(words);
  });
});

describe("a reply that quotes the model or the person", () => {
  it.each([
    ["billing", String.raw`Model provider m failed: 400 {"error":{"message":"Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"<function=write_file>{\"path\":\"src/billing/invoice.ts\"}</function>"}}`],
    ["401", String.raw`Model provider m failed: 400 {"error":{"message":"Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"<function=write_file>{\"content\":\"res.status(401).send(Unauthorized)\"}</function>"}}`],
    ["the person's words", 'Model provider m failed: 422 {"detail":[{"type":"string_type","loc":["body","messages"],"msg":"Input should be a valid string","input":"fix the billing page, it returns 401 unauthorized"}]}'],
    ["a field Omega does not know", `Model provider m failed: 400 {"error":{"message":"${"The request was refused. ".repeat(10)}","code":"bad_request","request_body":"fix the billing page, it returns 401 unauthorized"}}`]
  ])("is not judged by what it quotes: %s", (_words, message) => {
    const text = formatTuiTurnError(new Error(message));
    expect(text).toContain("Use /model to choose another model.");
    expect(text).not.toMatch(/credit|credential/u);
  });
});

it.each(["[null]", "[]", "{}", '{"error":null}', '{"error":"refused"}', "[1]", '"text"', "{not json}"])("reads an odd reply without failing: %s", (body) => {
  expect(formatTuiTurnError(new Error(`Model provider m failed: 400 ${body}`))).toContain("Use /model to choose another model.");
});
