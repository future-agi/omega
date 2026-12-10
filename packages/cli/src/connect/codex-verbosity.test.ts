import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSpec } from "@omega/core";
import { resolveConnectBackend } from "./backend.js";
import { OmegaConnectStore } from "./store.js";
import { RedactedSecret } from "./redacted-secret.js";
import type { ConnectVendor } from "./store.js";

/**
 * Codex CLI parity: on the ChatGPT-account backend, the Codex CLI sends the model catalog's
 * `default_verbosity` as `text.verbosity` (gpt-6-luna: "low"). Omega sent nothing, so on a 12-task
 * gpt-6-luna bench its final answers ran long (median 32 s vs Codex 19 s at an equal pass rate).
 *
 * Every case pins `CODEX_HOME` to a temp dir: an unset `CODEX_HOME` reads `~/.codex`, which would make
 * these assertions depend on the developer's machine.
 */
const agent: AgentSpec = {
  id: "agent_codex_verbosity_test",
  name: "Codex Verbosity Test",
  instructions: "Answer.",
  model: "placeholder",
  sandbox: { mode: "none" }
};

const CATALOG = {
  models: [
    { slug: "gpt-6-luna", visibility: "list", priority: 3, support_verbosity: true, default_verbosity: "low" },
    { slug: "gpt-5.6-sol", visibility: "list", priority: 5, support_verbosity: true, default_verbosity: "medium" },
    { slug: "gpt-6-astra", visibility: "list", priority: 1, support_verbosity: false, default_verbosity: "low" },
    { slug: "gpt-5.5", visibility: "list", priority: 9, support_verbosity: true, default_verbosity: "verbose" },
    { slug: "codex-auto-review", visibility: "hide", priority: 43, support_verbosity: true, default_verbosity: "high" }
  ]
};

let home: string;
let codexHome: string;
let emptyCodexHome: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-codex-verbosity-"));
  codexHome = mkdtempSync(path.join(tmpdir(), "omega-codex-verbosity-cache-"));
  emptyCodexHome = mkdtempSync(path.join(tmpdir(), "omega-codex-verbosity-empty-"));
  writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify(CATALOG));
});
afterEach(() => {
  for (const dir of [home, codexHome, emptyCodexHome]) rmSync(dir, { recursive: true, force: true });
});

/** Records the last request body and answers in whatever wire format the URL implies. */
function recordingFetch(record: { body?: Record<string, unknown>; url?: string }): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    record.url = String(url);
    record.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (record.url.includes("/chat/completions")) {
      return Response.json({
        id: "x",
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
      });
    }
    if (record.url.includes("anthropic")) {
      return Response.json({
        id: "msg",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        model: "m",
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 }
      });
    }
    if (record.body.stream === true) {
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } }
      );
    }
    return Response.json({ id: "r", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  }) as unknown as typeof fetch;
}

async function codexBody(model: string, env: Record<string, string>): Promise<Record<string, unknown>> {
  const store = new OmegaConnectStore({ dir: home, env: {} as NodeJS.ProcessEnv });
  await store.setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret("oai-oauth-tok", "openai-oauth"),
    source: "login",
    meta: { chatgptAccountId: "acct_xyz" }
  });
  const record: { body?: Record<string, unknown>; url?: string } = {};
  const result = await resolveConnectBackend({
    vendor: "openai",
    model,
    store,
    env: env as NodeJS.ProcessEnv,
    fetch: recordingFetch(record)
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.authMode).toBe("oauth");
  await result.provider.generate({
    agent: { ...agent, model: result.model },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"]
  });
  expect(record.url).toBe("https://chatgpt.com/backend-api/codex/responses");
  return record.body ?? {};
}

async function apiKeyBody(
  vendor: ConnectVendor,
  env: Record<string, string>,
  model?: string
): Promise<{ readonly url: string; readonly body: string }> {
  const dir = mkdtempSync(path.join(home, `${vendor}-`));
  const store = new OmegaConnectStore({ dir, env: {} as NodeJS.ProcessEnv });
  const record: { body?: Record<string, unknown>; url?: string } = {};
  const result = await resolveConnectBackend({
    vendor,
    store,
    ...(model !== undefined ? { model } : {}),
    env: env as NodeJS.ProcessEnv,
    fetch: recordingFetch(record)
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.authMode).toBe("apiKey");
  await result.provider.generate({
    agent: { ...agent, model: result.model },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"]
  });
  return { url: record.url ?? "", body: JSON.stringify(record.body) };
}

describe("Codex OAuth backend sends the catalog's text.verbosity (Codex CLI parity)", () => {
  it("gpt-6-luna carries text.verbosity 'low' from its catalog row", async () => {
    const body = await codexBody("gpt-6-luna", { CODEX_HOME: codexHome });
    expect(body.text).toEqual({ verbosity: "low" });
    // The rest of the Codex contract is untouched.
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
  });

  it("another row carries its own default, and an openai/-prefixed id resolves to the same row", async () => {
    expect((await codexBody("gpt-5.6-sol", { CODEX_HOME: codexHome })).text).toEqual({ verbosity: "medium" });
    expect((await codexBody("openai/gpt-6-luna", { CODEX_HOME: codexHome })).text).toEqual({ verbosity: "low" });
  });

  it("a hidden row still describes an explicitly chosen model", async () => {
    expect((await codexBody("codex-auto-review", { CODEX_HOME: codexHome })).text).toEqual({ verbosity: "high" });
  });

  it("OMEGA_CHAT_VERBOSITY overrides the catalog default (trimmed, case-insensitive)", async () => {
    expect((await codexBody("gpt-6-luna", { CODEX_HOME: codexHome, OMEGA_CHAT_VERBOSITY: "high" })).text)
      .toEqual({ verbosity: "high" });
    expect((await codexBody("gpt-6-luna", { CODEX_HOME: codexHome, OMEGA_CHAT_VERBOSITY: " Medium " })).text)
      .toEqual({ verbosity: "medium" });
  });

  it("an invalid OMEGA_CHAT_VERBOSITY is ignored: the catalog default still applies", async () => {
    for (const invalid of ["loud", "", "none", "0"]) {
      expect((await codexBody("gpt-6-luna", { CODEX_HOME: codexHome, OMEGA_CHAT_VERBOSITY: invalid })).text)
        .toEqual({ verbosity: "low" });
    }
  });

  it("omits text when the model has no catalog row, even with an override set", async () => {
    // gpt-6-sol is on the static Codex floor but absent from this cache.
    const body = await codexBody("gpt-6-sol", { CODEX_HOME: codexHome, OMEGA_CHAT_VERBOSITY: "low" });
    expect("text" in body).toBe(false);
  });

  it("omits text when the catalog says the model does not support verbosity, even with an override", async () => {
    const body = await codexBody("gpt-6-astra", { CODEX_HOME: codexHome, OMEGA_CHAT_VERBOSITY: "low" });
    expect("text" in body).toBe(false);
  });

  it("omits text when the catalog default is not a valid level", async () => {
    expect("text" in (await codexBody("gpt-5.5", { CODEX_HOME: codexHome }))).toBe(false);
  });

  it("omits text when there is no catalog at all", async () => {
    const body = await codexBody("gpt-6-luna", { CODEX_HOME: emptyCodexHome, OMEGA_CHAT_VERBOSITY: "low" });
    expect("text" in body).toBe(false);
  });
});

describe("every other backend's request is byte-identical with the catalog and the override present", () => {
  const verbosityEnv = (): Record<string, string> => ({ CODEX_HOME: codexHome, OMEGA_CHAT_VERBOSITY: "low" });
  const baselineEnv = (): Record<string, string> => ({ CODEX_HOME: emptyCodexHome });

  it("API-key OpenAI (public Responses API), even on a model the Codex catalog lists", async () => {
    const withVerbosity = await apiKeyBody("openai", { ...verbosityEnv(), OPENAI_API_KEY: "sk-test" }, "gpt-6-luna");
    const baseline = await apiKeyBody("openai", { ...baselineEnv(), OPENAI_API_KEY: "sk-test" }, "gpt-6-luna");
    expect(withVerbosity.url).toBe("https://api.openai.com/v1/responses");
    expect(withVerbosity.body).toBe(baseline.body);
    expect(withVerbosity.body).not.toContain("verbosity");
  });

  it("chat-completions (Groq)", async () => {
    const withVerbosity = await apiKeyBody("groq", { ...verbosityEnv(), GROQ_API_KEY: "gsk_test" });
    const baseline = await apiKeyBody("groq", { ...baselineEnv(), GROQ_API_KEY: "gsk_test" });
    expect(withVerbosity.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(withVerbosity.body).toBe(baseline.body);
    expect(withVerbosity.body).not.toContain("verbosity");
  });

  it("Gemini (Google's OpenAI-compatible chat-completions route)", async () => {
    const withVerbosity = await apiKeyBody("google", { ...verbosityEnv(), GEMINI_API_KEY: "AIza_test" });
    const baseline = await apiKeyBody("google", { ...baselineEnv(), GEMINI_API_KEY: "AIza_test" });
    expect(withVerbosity.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(withVerbosity.body).toBe(baseline.body);
    expect(withVerbosity.body).not.toContain("verbosity");
  });

  it("Anthropic Messages", async () => {
    const withVerbosity = await apiKeyBody("anthropic", { ...verbosityEnv(), ANTHROPIC_API_KEY: "test-key" });
    const baseline = await apiKeyBody("anthropic", { ...baselineEnv(), ANTHROPIC_API_KEY: "test-key" });
    expect(withVerbosity.url).toContain("api.anthropic.com");
    expect(withVerbosity.body).toBe(baseline.body);
    expect(withVerbosity.body).not.toContain("verbosity");
  });
});
