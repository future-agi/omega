import { atMoment } from "../asked-wait.js";
import { textTooLongToShow } from "../approval-edit-preview.js";
import { DecisionProjectionError } from "../decision-surface-projection.js";
import { describe, expect, it } from "vitest";
import { ModelRequestTooLargeError } from "@omega/core";
import { formatTuiRenderCrash, formatTuiStartupException, formatTuiToolNotRun, formatTuiTurnError, shorterReason, wayOutOnCard, whyToolDidNotRun } from "./turn-error-copy.js";
import { NosOfPerson } from "./no-of-person.js";
import path from "node:path";

const SECRET = "sk-ant-turn-copy-secret-424242";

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

  it.each([
    ["unknown model", "The model stub-model was not found (model not found) for key"],
    ["sandbox", "denied by sandbox: upstream echoed key"]
  ])("the %s card never prints a dashed third-party key from the provider body", (_label, prefix) => {
    const key = "sk-" + "proj-" + "Zq8vT3xL".repeat(5); // gitleaks:allow -- fixture
    const text = formatTuiTurnError(new Error(`Model provider gateway failed: 404 {${prefix} ${key}}`));
    expect(text).not.toContain(key);
    expect(text).not.toContain("Zq8vT3xL".repeat(3).slice(0, 20));
  });

  it.each([
    ["unknown model", "Invalid API key for model gpt-9 (model not found):"],
    ["sandbox", "denied by sandbox: upstream echoed key"]
  ])("the %s card never prints a dashed key escaped inside a JSON provider body", (_label, prefix) => {
    const key = "sk-" + "proj-" + "Zq8vT3xL".repeat(5); // gitleaks:allow -- fixture
    const body = JSON.stringify({ error: { message: `${prefix}\n${key}` } });
    const text = formatTuiTurnError(new Error(`Model provider gateway failed: 404 ${body}`));
    expect(text).not.toContain("Zq8vT3xL".repeat(3).slice(0, 20));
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

  it("a model Ollama does not have is named, not only \"Message failed.\"", () => {
    const text = formatTuiTurnError(new Error("Model provider llama3.3 failed: 404 {\"error\":\"model 'llama3.3' not found\"}"));
    expect(text).toContain("that model isn't available");
    expect(text).toContain("type /model to pick one");
    expect(text).toContain("model 'llama3.3' not found");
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
    const resetAtMs = Date.now() + 120_000;
    const error = Object.assign(new Error("429 Too Many Requests"), {
      rateLimit: {
        limitRequests: 100,
        remainingRequests: 7,
        limitTokens: 10000,
        remainingTokens: 250,
        resetAtMs
      }
    });
    const text = formatTuiTurnError(error);
    expect(text).toContain("7 of 100 requests remaining");
    expect(text).toContain("250 of 10000 tokens remaining");
    expect(text).not.toContain("free again"); // the time is the one of a limit that has room left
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

  it("reads a reply with a long run of backslashes at once", () => {
    const started = performance.now();
    formatTuiTurnError(new Error(`Model provider openai-responses failed: 400 ${JSON.stringify({ error: { message: "\\".repeat(40_000) } })}`));
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 60_000);
});

// X-6 (c) — "startup failures say what happened and what to do". Everything thrown while the session
// is being built used to render safeTuiError's one-size tail ("Check the connection and
// configuration, then retry"), which names neither the cause nor an action.
describe("formatTuiStartupException", () => {
  it("classifies a missing late chunk with a redacted basename and update action", () => {
    const error = Object.assign(new Error("Cannot find module '/opt/omega/chunks/late-paint.mjs'"), { code: "ERR_MODULE_NOT_FOUND" });
    const text = formatTuiStartupException(error);
    expect(text).toContain("required file late-paint.mjs");
    expect(text).toContain("omega update");
    expect(text).toContain("reinstall omega");
    expect(text).not.toContain("/opt/omega/chunks");
    expect(text).not.toContain("/model");
    expect(text).toContain("[TUI-STARTUP-002]");
  });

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

  it("still redacts credentials out of the details line, and leaves its paths", () => {
    const text = formatTuiStartupException(new Error(
      `boot failed: Bearer ${SECRET} reading /Users/alice/.omega/connect.json`
    ));
    expect(text).not.toContain(SECRET);
    expect(text).toContain("/Users/alice/.omega/connect.json");
    expect(text).toContain("[TUI-STARTUP-002]");
  });
});

// Audit: a render crash used to fall into `finally { exitProcess(0) }` — a vanished UI reporting
// success. This is the copy stderr + the crash-boundary card show instead.
describe("formatTuiRenderCrash", () => {
  it("says what happened and what to do, with the stable code", () => {
    const text = formatTuiRenderCrash(new Error("Cannot read properties of undefined (reading 'map')"));
    expect(text).toContain("The chat had to close. This was a fault in Omega, not something you did.");
    expect(text).toContain("omega -c goes on with this chat");
    expect(text).toContain("/bug");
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

it("reads a large damaged reply at once", () => {
  const started = performance.now();
  expect(formatTuiTurnError(new Error(`Model provider m failed: 403 ${"403 {".repeat(40_000)}`))).toContain("Message failed: your account is not allowed");
  expect(performance.now() - started).toBeLessThan(5_000);
}, 120_000);

describe("a call the person had said no to before", () => {
  it("says that and nothing of the words for the model", () => {
    const card = formatTuiToolNotRun(
      "shell",
      "Declined: the person said no to npm test before, so it was not asked again and did not run. Do not try it again; say in one sentence what is missing and offer another way.",
    )!;
    expect(card).toMatch(/^Not run: you said no to npm test\./u);
    expect(card).toContain("If you want it after all, write it in your next message: npm test");
    expect(whyToolDidNotRun(card)).toBe("you said no before");
    expect(wayOutOnCard(card)).toEqual([expect.stringContaining("write it in your next message: npm test")]);
    expect(card).not.toMatch(/confirmation|Do not try|once or session|Ask again/u);
    // The row that closes the answer names the command itself, and the code stays on the card.
    expect(whyToolDidNotRun(card)).toBe("you said no before");
    expect(card).toContain("[TUI-TOOL-");
  });

  it("names the choice the card has now", () => {
    const card = formatTuiToolNotRun(
      "shell",
      "Declined: this high-risk command not confirmed.",
    )!;
    expect(card).toContain("then choose yes to allow it");
  });
});

describe("a step that was left out after a change that did not happen", () => {
  const REST = "so this call will not write it either. Do not try another way in this turn — no redirect, tee, cp/mv, sed -i or heredoc reaches a path the operator has closed. Say what you would have written. If the operator asks for it again in a new message, try again then — it goes back through the normal approval gate.";
  const leftOut = (files: string, nos?: NosOfPerson): string => formatTuiToolNotRun("shell", `Declined earlier in this turn: the operator declined a write to ${files}, ${REST}`, undefined, false, nos)!;
  const NOT_HAPPENED = "did not happen and must not be attempted by any other means in this turn — no shell redirect, tee, cp/mv, sed -i or heredoc. Report what you would have written. It goes back through the normal approval gate.";
  const ASKED = "Declined: the operator chose deny on the approval prompt for";
  const result = (name: string, error: string, metadata?: object) => ({ id: "1", name, ok: false, content: null, error, ...metadata }) as Parameters<NosOfPerson["after"]>[0];
  const no = (file: string, name = "edit_file") => result(name, `${ASKED} the edit to ${file}. The write to ${file} ${NOT_HAPPENED}`);
  const nosTo = (...files: string[]): NosOfPerson => files.reduce((nos, file) => nos.after(no(file)), new NosOfPerson());

  it("says which no of the person it was, and that nobody was asked about this one", () => {
    const card = leftOut("src/cart.js", nosTo("src/cart.js"));
    expect(card.split("\n")).toEqual([
      "Not run: because of your no to cart.js. [TUI-TOOL-005]",
      "You said no to a change of src/cart.js.",
      "This step could change it too, so Omega left it out without asking.",
      "If you want it after all, say so in your next message.",
    ]);
    expect(whyToolDidNotRun(card)).toBe("because of your no to cart.js");
    expect(wayOutOnCard(card)).toEqual([]);
  });

  it("says nothing of a no when the person gave none", () => {
    const byRule = result("edit_file", `Declined: Blocked by permission profile mine: a rule of it denies edit_file. The write to src/cart.js ${NOT_HAPPENED}`);
    const noAnswer = result("edit_file", "Declined: no answer — the approval prompt for the edit to src/cart.js timed out with nobody answering.", { metadata: { approval: { metadata: { declineCause: "timed_out" } } } });
    for (const nos of [undefined, new NosOfPerson(), new NosOfPerson().after(byRule).after(noAnswer), nosTo("src/tax.js", "src/cart.jsx", "cart.js")]) {
      const card = leftOut("src/cart.js", nos);
      expect(card.split("\n").slice(0, 2)).toEqual([
        "Not run: because changing cart.js was not allowed. [TUI-TOOL-005]",
        "A change of src/cart.js was not allowed.",
      ]);
      expect(card).not.toMatch(/your no|you said/iu);
    }
  });

  it("a change that a rule refused does not say that it asked", () => {
    for (const by of ['Blocked by permission profile "mine".', "Blocked by managed settings: a rule for edit_file."]) {
      const card = formatTuiToolNotRun("edit_file", `Declined: ${by} The write to src/cart.js ${NOT_HAPPENED}`)!;
      expect(card.split("\n")).toEqual(["Not run: not allowed here. [TUI-TOOL-002]", by, "Nothing was changed, and you were not asked."]);
      expect(whyToolDidNotRun(card)).toBe("not allowed here");
    }
  });

  it("a no to the question of a rule is a no of the person too", () => {
    const answered = result("edit_file", `Declined: Declined policy confirmation (a rule asks). The write to src/cart.js ${NOT_HAPPENED}`, { metadata: { approval: { metadata: { declineCause: "denied" } } } });
    expect(whyToolDidNotRun(leftOut("src/cart.js", new NosOfPerson().after(answered)))).toBe("because of your no to cart.js");
  });

  it("the no of an earlier message is over", () => {
    const nos = nosTo("src/cart.js");
    nos.forget();
    expect(leftOut("src/cart.js", nos)).not.toMatch(/your no|you said/iu);
  });

  it("names several files, and only those the person refused", () => {
    const why = (files: string, nos: NosOfPerson) => whyToolDidNotRun(leftOut(files, nos));
    expect(why("src/cart.js, src/tax.js", nosTo("src/cart.js", "src/tax.js"))).toBe("because of your no to cart.js and tax.js");
    expect(leftOut("src/cart.js, src/tax.js", nosTo("src/cart.js", "src/tax.js"))).toContain("You said no to changes of src/cart.js and src/tax.js.\nThis step could change them too,");
    expect(why("a/x.js, b/x.js", nosTo("a/x.js", "b/x.js"))).toBe("because of your no to x.js and 1 more");
    // The sentence names three, and the gate says all of them beside it.
    const five = ["a.js", "b.js", "c.js", "d.js", "e.js"];
    for (const [many, more, told] of [[4, 3, "a.js, b.js, c.js and d.js."], [5, 4, "a.js, b.js, c.js and 2 more."]] as const) {
      const files = five.slice(0, many), named = `a.js, b.js, c.js and ${many - 3} more`;
      const held = result("shell", "Declined earlier in this turn: x", { metadata: { approval: { metadata: { declinedWritePaths: files.map((file) => path.join(path.sep, "shop", file)) } } } });
      const card = leftOut(named, nosTo(...files).after(held));
      expect(whyToolDidNotRun(card)).toBe(`because of your no to a.js and ${more} more`);
      expect(card).toContain(`You said no to changes of ${told}`);
      // A rule refused the last one.
      expect(whyToolDidNotRun(leftOut(named, nosTo(...files.slice(0, 3)).after(held)))).toBe("because of your no to a.js and 2 more");
    }
    expect(why("src/cart.js, src/tax.js", nosTo("src/tax.js"))).toBe("because of your no to tax.js");
    // A name with a comma in it is one file.
    expect(why("src/a, b.js", nosTo("src/a, b.js"))).toBe("because of your no to a, b.js");
  });

  it("a no to a command is not called a no to a file that the person never saw", () => {
    const nos = new NosOfPerson().after(result("shell", `${ASKED} this high-risk command (writes_workspace_file). The write to build.log ${NOT_HAPPENED}`));
    expect(leftOut("build.log", nos).split("\n").slice(0, 2)).toEqual([
      "Not run: because of your no to an earlier command. [TUI-TOOL-005]",
      "You said no to a command that could change build.log.",
    ]);
  });

  it.each(["src/cart.js", "a.js, b.js", "a.js, b.js, c.js and 4 more", "files of this folder", `src/${"long".repeat(30)}.js`])(
    "has no word of the program or for the model in it: %s",
    (files) => {
      for (const nos of [undefined, nosTo(files)]) {
        const card = leftOut(files, nos), why = whyToolDidNotRun(card)!;
        expect(why).toMatch(nos === undefined ? /^because (?:changing .+|an earlier change) was not allowed$/u : /^because of your no to /u);
        expect(why.length).toBeLessThanOrEqual(75);
        expect(shorterReason(why)).toBe(nos === undefined ? "not allowed" : "because of your no");
        expect(card).not.toMatch(/\bgates?\b|\/mode|operator|declined|refused|redirect|heredoc/u);
        for (const line of files.length > 60 ? [] : card.split("\n")) expect(line.length).toBeLessThanOrEqual(76);
      }
    },
  );

  it("the refused change itself says so in plain words, with what the person wrote and nothing for the model", () => {
    const own = (error: string, name = "edit_file") => formatTuiToolNotRun(name, error)!;
    const refused = own(`${ASKED} the edit to src/cart.js. The write to src/cart.js ${NOT_HAPPENED}`);
    expect(refused.split("\n")).toEqual([
      "Not run: you said no. [TUI-TOOL-002]",
      "Nothing was changed.",
      "If you want it after all, say so in your next message.",
    ]);
    expect(whyToolDidNotRun(refused)).toBe("you said no");
    const answered = own(`${ASKED} the edit to src/cart.js. In place of a yes they wrote: "The write to b.js is \\"fine\\"" The write to src/cart.js did not happen, and no shell line may make it in this turn. Where their words ask for another change of that file, make it with file_write or edit_file: they are asked again.`);
    expect(answered.split("\n")[1]).toBe('You wrote: "The write to b.js is \\"fine\\""');
    expect(answered).not.toMatch(/shell line|file_write/u);
    // Cards of an older version, in a chat that is opened again.
    expect(whyToolDidNotRun("Tool edit_file was declined — you chose deny on its approval card. [TUI-TOOL-002]\nx")).toBe("you said no");
  });

  it("a script that a rule stopped is no answer of the person", () => {
    const stopped = formatTuiToolNotRun("run_orchestration_script", "too long", { status: "refused", reason: "script_too_large", message: "Text with the words you chose deny in it." });
    for (const words of [stopped, "Tool run_orchestration_script was refused and did not run. [script_too_large]\nyou chose deny"])
      if (words !== undefined) expect(whyToolDidNotRun(words)).toBe("not allowed here");
  });
});

describe("a fault of Omega itself", () => {
  it.each([
    ["RangeError", new RangeError("Maximum call stack size exceeded")],
    ["TypeError", new TypeError("Cannot read properties of undefined (reading 'length')")],
    ["DecisionProjectionError", new DecisionProjectionError("K1_REDACTION_FAILED")],
  ])("is not blamed on the model: %s", (_name, error) => {
    expect(formatTuiTurnError(error)).toBe([
      "Message failed: Omega itself broke on it, not your model or your account.",
      "Fix: /retry sends the message again. If it comes back, type /bug to report it.",
      "[TUI-TURN-001]",
    ].join("\n"));
  });

  it.each([
    ["an ellipsis", "sk-ant-abc…def", "“…”"],
    ["a curly quote", "“sk-ant-abcdef”", "““”"],
    ["a line break", "sk-ant-abc\ndef", "such as a line break"],
  ])("names a key that no request can carry, without the key: %s", (_name, key, sign) => {
    let thrown: unknown;
    try { new Headers({ authorization: `Bearer ${key}` }); } catch (error) { thrown = error; }
    const card = formatTuiTurnError(thrown);
    expect(card).toBe([
      `Message failed: the key for this provider has a character that no key has: ${sign}.`,
      "Fix: copy the key again and enter it with /login. If you gave this provider headers of its own, look there too.",
      "[TUI-TURN-001]",
    ].join("\n"));
    expect(card).not.toContain("sk-ant");
  });

  it.each([
    new RangeError("OMEGA_CHAT_TURN_MS must be 1 or 0, got 7"),
    new TypeError("The provider's base URL is not a URL"),
    Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" }),
    Object.assign(new RangeError("Maximum call stack size exceeded"), { code: "ERR_X" }),
  ])("does not take the blame for a message with words of its own: %s", (error) => {
    expect(formatTuiTurnError(error)).not.toContain("Omega itself");
  });

  it("says why a text that no card can show was not written", () => {
    const reason = textTooLongToShow("long.txt", undefined, "a".repeat(1_000_001))!;
    expect(whyToolDidNotRun(formatTuiToolNotRun("file_write", reason) ?? "")).toBe("too long to show for a yes");
  });

  it("leaves what a provider or the network said as it is", () => {
    const refused = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") });
    expect(formatTuiTurnError(refused)).not.toContain("Omega itself");
    expect(formatTuiTurnError(new TypeError("fetch failed"))).not.toContain("Omega itself");
    expect(formatTuiTurnError(new Error("model returned an empty response"))).toContain("Use /model to choose another model.");
  });
});

describe("a page that an answer for the whole message left out", () => {
  it.each([
    ["Omega did not run it: you said no to a page for this message.", "you said no"],
    ["Omega did not run it: you said no to the web for this message.", "you said no"],
    ["Omega did not run it: you did not allow this page for this message.", "you did not allow it"],
    ["Omega did not run it: a helper made up this address, and it holds something that looks like a key or a password.", "not allowed here"],
  ])("%s", (reason, why) => {
    const card = formatTuiToolNotRun("web_fetch", reason)!;
    expect(whyToolDidNotRun(card)).toBe(why);
    expect(card).toContain(reason.replace("Omega did not run it: ", ""));
  });

  it("a command that Omega did not run speaks of no page", () => {
    const card = formatTuiToolNotRun("shell", "Omega did not run it: this git command needs a program of your own.");
    expect(card ?? "").not.toContain("Nothing was opened");
  });
});
