import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { augmentArgsWithConfig } from "./config.js";
import { argsWithNamedProvider, savedProviderLeft, typedOverSignIn } from "./line-model-target.js";
import { leftSavedProviderLine, typedOverSignInLine } from "./saved-payer.js";

const KEYS = {
  GEMINI_API_KEY: "google-key",
  GROQ_API_KEY: "groq-key",
  MISTRAL_API_KEY: "mistral-key",
};
const STAY = "To stay on the sign-in, start without --model or name an OpenAI model.";

/** Saved for OpenAI, `--model <maker>/<id>` typed: who is asked with which key, and what the chat says about it. */
describe("who is asked for another maker's model, and what the chat says", () => {
  let home: string;
  let sent: string[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-saved-payer-"));
    sent = [];
    vi.stubGlobal("fetch", fetchStub);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = headers.get("authorization") ?? headers.get("x-goog-api-key") ?? "no key";
    if (init?.method === "POST")
      sent.push(`${new URL(String(input)).host} ${key.replace(/^Bearer /u, "")}`);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  }) as typeof globalThis.fetch;

  const start = async (
    saved: "sign-in" | "key",
    gatewayLogin: boolean,
    model: string,
    keys: Record<string, string>,
  ) => {
    const env = { HOME: home, OMEGA_HOME: home, ...keys } as NodeJS.ProcessEnv;
    await new OmegaConnectStore({ dir: home, env }).setCredential({
      vendor: "openai",
      authMode: saved === "key" ? "apiKey" : "oauth",
      secret: new RedactedSecret(saved === "key" ? "openai-key" : "sign-in-token", "test"),
      source: "login",
      ...(saved === "key"
        ? {}
        : { expiresAt: Date.now() + 3_600_000, meta: { chatgptAccountId: "acct_test" } }),
    });
    if (gatewayLogin)
      saveGatewayAuth(
        {
          gatewayUrl: "https://gateway.futureagi.com",
          authMode: "api_key",
          accessToken: "gateway-login",
          user: { id: "u1", email: "user@example.com", name: "User" },
          org: { id: "o1", name: "Org", plan: "free" },
        },
        env,
      );
    const args = ["--model", model];
    const config = { backend: "openai" };
    const chat = await resolveChatBackend(
      { env, fetch: fetchStub },
      augmentArgsWithConfig(argsWithNamedProvider(args, config.backend, { env }), config, env),
    );
    if (!chat.ok) return { asked: sent, says: chat.message };
    const request = { messages: [{ role: "user", content: "hi" }] };
    await chat.provider.generate(request as never).catch(() => undefined);
    const typed = typedOverSignIn(args, config.backend, { env });
    const says =
      (typed && typedOverSignInLine(typed, chat.provider, chat.resolvedCredentialVendor, env)) ??
      leftSavedProviderLine(savedProviderLeft(args, config.backend), chat.provider, env);
    return { asked: [...new Set(sent)], says };
  };

  const paidBy = (name: string, variable: string) =>
    `${name} answers and is paid with the key in ${variable}, not with your ChatGPT sign-in. ${STAY}`;
  const noKey = (name: string, id: string, model: string) =>
    `This chat stays on your ChatGPT sign-in, which has no ${model}: there is no key for ${name} here. Add one with \`omega login ${id} --api-key\`.`;
  const local = "localhost:11434 local";
  const own = (name: string, backend: string, model: string, id: string) =>
    ` has no ${model}, so nothing was sent. ${name} starts with \`--backend ${backend} --model ${id}\`.`;

  /** model, asked with a key of its own, its variable, name, id. */
  const makers = [
    [
      "google/gemini-3.5-flash",
      "generativelanguage.googleapis.com google-key",
      "GEMINI_API_KEY",
      "Google",
      "google",
    ],
    ["groq/openai/gpt-oss-120b", "api.groq.com groq-key", "GROQ_API_KEY", "Groq", "groq"],
    [
      "mistral/mistral-large-latest",
      "api.mistral.ai mistral-key",
      "MISTRAL_API_KEY",
      "Mistral",
      "mistral",
    ],
  ] as const;

  for (const gatewayLogin of [false, true]) {
    const beside = gatewayLogin ? " beside a gateway login" : "";
    it.each(makers)(`%s on a sign-in${beside}`, async (model, asked, variable, name, id) => {
      expect(await start("sign-in", gatewayLogin, model, KEYS)).toEqual({
        asked: [asked],
        says: paidBy(name, variable),
      });
      sent = [];
      const without = await start("sign-in", gatewayLogin, model, {});
      expect(without.says).toBe(noKey(name, id, model));
      expect(without.asked).toEqual(["chatgpt.com sign-in-token"]);
    });

    it.each(makers)(`%s on a saved key${beside}`, async (model, asked, variable, name) => {
      expect(await start("key", gatewayLogin, model, KEYS)).toEqual({
        asked: [asked],
        says: `${name} answers and is paid with the key in ${variable}, not your saved provider OpenAI. To stay on OpenAI, start without --model or name one of its models.`,
      });
      sent = [];
      const without = await start("key", gatewayLogin, model, {});
      expect(without.asked).toEqual([]);
      expect(without.says).toContain(variable);
    });

    it.each(["sign-in", "key"] as const)(`the others on a %s${beside}`, async (saved) => {
      const signIn = saved === "sign-in";
      expect(await start(saved, gatewayLogin, "ollama/qwen3", KEYS)).toEqual({
        asked: [local],
        says: signIn ? `Ollama answers, not your ChatGPT sign-in. ${STAY}` : undefined,
      });
      sent = [];
      expect(await start(saved, gatewayLogin, "openai/gpt-5.5", KEYS)).toEqual({
        asked: [signIn ? "chatgpt.com sign-in-token" : "api.openai.com openai-key"],
        says: undefined,
      });
      sent = [];
      const here = signIn ? "Your ChatGPT sign-in" : "OpenAI";
      for (const [name, backend, id] of [
        ["Claude Code", "claude-code", "opus"],
        ["Omega Gateway", "gateway", "openai/gpt-4o"],
        // From a key the chat goes to Vertex AI, which then asks for its own service account.
        ...(signIn ? [["Google Vertex AI", "vertex", "gemini-3.5-flash"] as const] : []),
      ] as const)
        expect(await start(saved, gatewayLogin, `${backend}/${id}`, KEYS)).toEqual({
          asked: [],
          says: here + own(name, backend, `${backend}/${id}`, id),
        });
    });
  }

  it("an added provider whose key is in a variable is not said to have a saved key", async () => {
    const mine = {
      baseUrl: "https://mine.example/v1",
      defaultModel: "m1",
      auth: { env: "MYKEY" },
    };
    const file = path.join(home, "models.json");
    writeFileSync(file, JSON.stringify({ version: 1, providers: { mine } }), { mode: 0o600 });
    expect(await start("key", false, "mine/m1", { MYKEY: "my-key" })).toEqual({
      asked: ["mine.example my-key"],
      says: "mine answers and is paid with its own key, not your saved provider OpenAI. To stay on OpenAI, start without --model or name one of its models.",
    });
  });
});
