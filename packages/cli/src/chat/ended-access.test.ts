import { untilMoment } from "./asked-wait.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import {
  accessChoices,
  accessEnd,
  endedAccess,
  endedBefore,
  newerAccessText,
  renewalUnanswered,
  withEndedAccess,
} from "./ended-access.js";

const said = (status: number, body: unknown): Error =>
  new Error(`Model provider claude-opus-5-6 failed: ${status} ${JSON.stringify(body)}`);
const claude = { vendor: "anthropic", source: "store", authMode: "oauth" } as const;
const REVOKED = said(401, {
  type: "error",
  error: { type: "authentication_error", message: "OAuth access token has been revoked." },
});

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-ended-"));
  env = { OMEGA_HOME: home };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const asked = () => ({ model: "claude-opus-5-6", provider: "anthropic", env });
const save = (credentials: Record<string, object>): void => {
  const entries = Object.entries(credentials).map(([vendor, entry]) => [
    vendor,
    { vendor, secret: `fake-${vendor}`, ...entry },
  ]);
  writeFileSync(
    path.join(home, "connect.json"),
    JSON.stringify({ version: 1, credentials: Object.fromEntries(entries) }),
    { mode: 0o600 },
  );
};

describe("what a provider's reply says ended", () => {
  it.each([
    [REVOKED, "revoked"],
    [
      said(401, { error: { message: "Your token has been invalidated.", code: "token_revoked" } }),
      "revoked",
    ],
    [
      said(401, {
        error: { message: "Provided authentication token is expired.", code: "token_expired" },
      }),
      "expired",
    ],
    [
      said(401, { error: { type: "authentication_error", message: "invalid x-api-key" } }),
      "refused",
    ],
    [
      said(429, {
        error: { type: "usage_limit_reached", message: "The usage limit has been reached" },
      }),
      "plan used up",
    ],
    [
      said(403, {
        error: { type: "usage_not_included", message: "To use Codex, upgrade to Plus." },
      }),
      "not in the plan",
    ],
    [
      said(429, {
        error: { code: "insufficient_quota", message: "You exceeded your current quota" },
      }),
      "no credit",
    ],
    [
      said(403, {
        error: { type: "permission_error", message: "OAuth is not allowed for this organization." },
      }),
      "no access",
    ],
  ])("%s", (error, why) => {
    expect(accessEnd(error.message)).toBe(why);
  });

  it.each([
    "fetch failed",
    "read ECONNRESET",
    "getaddrinfo ENOTFOUND api.anthropic.com",
    'Model provider claude-opus-5-6 failed: 529 {"error":{"type":"overloaded_error","message":"Overloaded"}}',
    "Model provider claude-opus-5-6 failed: 503 Service Unavailable",
    'Model provider claude-opus-5-6 failed: 429 {"error":{"message":"Rate limit reached, try again in 2s"}}',
    "Model provider claude-opus-5-6 failed: 403 <html><style>a{}</style>Blocked by your network</html>",
    'Model provider claude-opus-5-6 failed: 500 {"error":{"message":"boom"}}',
    'Model provider claude-opus-5-6 failed: 503 {"error":{"message":"authentication token is expired"}}',
    "Model provider claude-opus-5-6 failed: 401 <html><body>Sign in to this network</body></html>",
  ])("nothing ended: %s", (reply) => {
    expect(accessEnd(reply)).toBeUndefined();
  });
});

describe("the sentence", () => {
  it("names the sign-in or the key, and what is true about it", () => {
    const sentence = (error: Error, sent: Parameters<typeof endedAccess>[1]) =>
      endedAccess(error, sent, asked(), 0)?.sentence;
    expect(sentence(REVOKED, claude)).toBe(
      "Your Claude sign-in has ended. Anthropic no longer accepts it.",
    );
    const expired = said(401, { error: { message: "Token is expired." } });
    expect(sentence(expired, { ...claude, vendor: "openai" })).toBe(
      "Your ChatGPT sign-in has expired.",
    );
    const refused = said(401, { error: { message: "invalid x-api-key" } });
    expect(sentence(refused, { ...claude, authMode: "apiKey" })).toBe(
      "Anthropic does not accept your saved key.",
    );
    env.ANTHROPIC_API_KEY = "sk-ant-fake";
    expect(sentence(refused, { vendor: "anthropic", source: "env", authMode: "apiKey" })).toBe(
      "Anthropic does not accept the key in ANTHROPIC_API_KEY.",
    );
    const usedUp = said(429, { error: { type: "usage_limit_reached", resets_in_seconds: 7200 } });
    expect(sentence(usedUp, { ...claude, vendor: "openai" })).toBe(
      `Your ChatGPT plan is used up ${untilMoment(7_200_000, 0)}.`,
    );
    const noAccess = said(403, { error: { message: "Not allowed for this organization." } });
    expect(sentence(noAccess, claude)).toBe(
      "Anthropic gives your Claude sign-in no access: Not allowed for this organization.",
    );
  });

  it("is not given when the provider itself was not asked, or did not say no to the renewal", () => {
    expect(endedAccess(REVOKED, undefined, asked())).toBeUndefined();
    const elsewhere = { host: "127.0.0.1:8080", variable: "ANTHROPIC_BASE_URL" };
    expect(endedAccess(REVOKED, { ...claude, elsewhere }, asked())).toBeUndefined();
    expect(endedAccess(REVOKED, { ...claude, renewalCutOff: () => true }, asked())).toBeUndefined();
    expect(renewalUnanswered(REVOKED, { ...claude, renewalCutOff: () => true })).toMatch(
      /^Omega could not renew your Claude sign-in just now, .+ or sign in again with \/login\.$/u,
    );
    expect(renewalUnanswered(REVOKED, claude)).toBeUndefined();
    const busy = said(529, { error: { message: "Overloaded" } });
    expect(renewalUnanswered(busy, { ...claude, renewalCutOff: () => true })).toBeUndefined();
    env.ANTHROPIC_BASE_URL = "http://127.0.0.1:8080";
    expect(endedAccess(REVOKED, { ...claude, authMode: "apiKey" }, asked())).toBeUndefined();
  });

  it("is short in the status line, and another one when the person signed in again meanwhile", () => {
    const refused = said(401, { error: { message: "invalid x-api-key" } });
    const key = { ...claude, vendor: "groq", authMode: "apiKey" } as const;
    expect(endedAccess(REVOKED, claude, asked())?.short).toBe("Claude sign-in ended");
    expect(endedAccess(refused, key, asked())?.short).toBe("Groq key refused");
    expect(newerAccessText(claude, true)).toBe(
      "You signed in to Claude again in the meantime. Your message is sent with that sign-in.",
    );
    expect(newerAccessText(key, false)).toBe(
      "Another Groq key was saved in the meantime. This chat uses that key from your next message on.",
    );
  });

  it("is said again at the next start, until its time is over", () => {
    const until = 7_200_000;
    const usedUp = said(429, { error: { type: "usage_limit_reached", resets_in_seconds: 7200 } });
    const { mark } = endedAccess(usedUp, claude, asked(), 0)!;
    expect(mark).toEqual({ why: "plan used up", until });
    expect(endedBefore({ ...claude, ended: mark }, env, until - 60_000)?.sentence).toBe(
      `Your Claude plan is used up ${untilMoment(until, until - 60_000)}.`,
    );
    expect(endedBefore({ ...claude, ended: mark }, env, until)).toBeUndefined();
    expect(endedBefore(claude, env)).toBeUndefined();
    const noTime = said(429, { error: { type: "usage_limit_reached" } });
    expect(endedAccess(noTime, claude, asked())).not.toHaveProperty("mark");
  });
});

describe("the ways on", () => {
  const listed = [
    { vendor: "anthropic", defaultModel: "claude-opus-5-6", configured: true, via: "connect" },
    { vendor: "groq", defaultModel: "llama", configured: true, via: "env" },
    { vendor: "mistral", defaultModel: "mistral-large", configured: true, via: "connect" },
    { vendor: "openai", defaultModel: "gpt-6-luna", configured: true, via: "connect" },
    { vendor: "xai", defaultModel: "grok", configured: false },
  ];

  it("name the model and who pays, a plan before a key, and end with not now", () => {
    save({
      anthropic: { authMode: "oauth" },
      mistral: { authMode: "apiKey" },
      openai: { authMode: "oauth" },
    });
    env.GROQ_API_KEY = "gsk-fake";
    const ended = endedAccess(REVOKED, claude, asked())!;
    expect(accessChoices(ended, claude, listed, env).map(({ label }) => label)).toEqual([
      "Sign in to Claude again",
      "Go on with OpenAI (gpt-6-luna), paid with your ChatGPT plan",
      "Go on with Groq (llama), each request charged to the key in GROQ_API_KEY",
      "Go on with Mistral (mistral-large), each request charged to your saved Mistral key",
      "Not now",
    ]);
  });

  it("offer no other key while one in the environment goes first", () => {
    const refused = said(401, { error: { message: "invalid x-api-key" } });
    const first = (vendor: string, source: "env" | "store") => {
      const sent = { vendor, source, authMode: "apiKey" } as const;
      return accessChoices(endedAccess(refused, sent, asked())!, sent, [], env)[0]?.label;
    };
    expect(first("anthropic", "store")).toBe("Enter another Anthropic key");
    expect(first("anthropic", "env")).toBe("Sign in to Claude");
    expect(first("mistral", "env")).toBe("Not now");
  });

  it("leave out one that ended too, and a key the person said no to", () => {
    save({
      anthropic: { authMode: "oauth" },
      openai: { authMode: "oauth", ended: { why: "revoked" } },
    });
    env.GROQ_API_KEY = "gsk-fake";
    writeFileSync(
      path.join(home, "chat-model-choice.json"),
      JSON.stringify({ refusedEnvKeys: ["GROQ_API_KEY"] }),
    );
    const ended = endedAccess(REVOKED, claude, asked())!;
    const rows = withEndedAccess(listed, { own: home, base: home });
    expect(rows.find(({ vendor }) => vendor === "openai")?.ended).toBe("sign-in ended");
    expect(accessChoices(ended, claude, rows, env).map(({ kind }) => kind)).toEqual([
      "sign-in",
      "not-now",
    ]);
  });
});

describe("the note in connect.json", () => {
  const credential = (secret: string) =>
    ({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(secret, "test"),
    }) as const;

  it("stays with its own entry: a new sign-in and an answer take it away", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential(credential("fake-one"));
    const ended = { why: "revoked" };
    const isOne = (saved: { readonly secret: RedactedSecret }) =>
      saved.secret.reveal() === "fake-one";
    expect(await store.markEnded("anthropic", ended, isOne)).toBe(true);
    expect((await store.load()).credentials.anthropic?.ended).toEqual(ended);
    await store.markEnded("anthropic", undefined);
    expect((await store.load()).credentials.anthropic).not.toHaveProperty("ended");

    await store.markEnded("anthropic", ended);
    await store.setCredential(credential("fake-two"));
    expect((await store.load()).credentials.anthropic).not.toHaveProperty("ended");
    expect(await store.markEnded("anthropic", ended, isOne)).toBe(false);
    expect((await store.load()).credentials.anthropic).not.toHaveProperty("ended");
  });
});
