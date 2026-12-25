import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { isTransientChatError } from "../chat/retry-policy.js";
import { copilotTokenUrl, createCopilotOAuthFetch, type CopilotGitHubTokenSource } from "./copilot-token-exchange.js";

const GITHUB_TOKEN = "github-oauth-test-token-1";

function tokenSource(tokens: string[] = [GITHUB_TOKEN]): CopilotGitHubTokenSource & { refreshes: number } {
  let index = 0;
  const source = {
    refreshes: 0,
    getToken: () => tokens[index]!,
    ensureFresh: async () => undefined,
    refreshOnUnauthorized: async () => {
      if (index + 1 >= tokens.length) return false;
      index += 1;
      source.refreshes += 1;
      return true;
    }
  };
  return source;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const COMPAT = "https://api.githubcopilot.com";

describe("createCopilotOAuthFetch", () => {
  it("uses api.github.com, or api.<host> for a GitHub Enterprise login (stored host first, then GH_HOST)", () => {
    expect(copilotTokenUrl(undefined, {})).toBe("https://api.github.com/copilot_internal/v2/token");
    expect(copilotTokenUrl("github.acme.example", { GH_HOST: "other.example" })).toBe("https://api.github.acme.example/copilot_internal/v2/token");
    expect(copilotTokenUrl(undefined, { GH_HOST: "https://ghe.example.org" })).toBe("https://api.ghe.example.org/copilot_internal/v2/token");
    expect(copilotTokenUrl(undefined, { GH_HOST: "ftp://bad host" })).toBe("https://api.github.com/copilot_internal/v2/token");
  });

  it("sends the exchanged Copilot token, never the GitHub token, and moves requests to the endpoint the exchange names", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const copilotFetch = createCopilotOAuthFetch({
      tokenManager: tokenSource(),
      compatBaseUrl: COMPAT,
      env: {},
      baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        seen.push({ url, auth });
        if (url.endsWith("/copilot_internal/v2/token")) {
          return json({ token: "tid=session-1", expires_at: Math.floor(Date.now() / 1000) + 1800, endpoints: { api: "https://api.business.githubcopilot.com/" } });
        }
        return json({ ok: true });
      }) as typeof fetch
    });
    const response = await copilotFetch(`${COMPAT}/chat/completions`, { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      { url: "https://api.github.com/copilot_internal/v2/token", auth: `token ${GITHUB_TOKEN}` },
      { url: "https://api.business.githubcopilot.com/chat/completions", auth: "Bearer tid=session-1" }
    ]);
  });

  it("shares one exchange between concurrent requests and reuses the token until a minute before it expires", async () => {
    let exchanges = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const copilotFetch = createCopilotOAuthFetch({
      tokenManager: tokenSource(),
      compatBaseUrl: COMPAT,
      env: {},
      baseFetch: (async (input: string | URL | Request) => {
        if (String(input).endsWith("/copilot_internal/v2/token")) {
          exchanges += 1;
          await gate;
          return json({ token: `tid=session-${exchanges}`, expires_at: Math.floor(Date.now() / 1000) + 1800 });
        }
        return json({ ok: true });
      }) as typeof fetch
    });
    const pending = [1, 2, 3].map(() => copilotFetch(`${COMPAT}/chat/completions`));
    release();
    await Promise.all(pending);
    await copilotFetch(`${COMPAT}/chat/completions`);
    expect(exchanges).toBe(1);
  });

  it("refreshes the GitHub token once when the exchange answers 401, and fails closed with a clear error when GitHub refuses", async () => {
    const source = tokenSource([GITHUB_TOKEN, "github-oauth-test-token-2"]);
    const exchangeAuth: (string | null)[] = [];
    let chatCalls = 0;
    const copilotFetch = createCopilotOAuthFetch({
      tokenManager: source,
      compatBaseUrl: COMPAT,
      env: {},
      baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/copilot_internal/v2/token")) {
          exchangeAuth.push(new Headers(init?.headers).get("authorization"));
          return json({ message: "no Copilot seat" }, exchangeAuth.length === 1 ? 401 : 403);
        }
        chatCalls += 1;
        return json({ ok: true });
      }) as typeof fetch
    });
    await expect(copilotFetch(`${COMPAT}/chat/completions`)).rejects.toThrow(/copilot_internal\/v2\/token/);
    expect(source.refreshes).toBe(1);
    expect(exchangeAuth).toEqual([`token ${GITHUB_TOKEN}`, "token github-oauth-test-token-2"]);
    expect(chatCalls).toBe(0);
  });

  it.each([
    [401, /no longer accepts this sign-in \(401 at .*Run `omega login github-copilot --oauth` again/u, {}],
    [403, /no access to Copilot \(403 at .*Start a Copilot plan at .* or run `omega login github-copilot --oauth`/u, {}],
    [500, /Failed to exchange the GitHub OAuth token/u, {}],
    [403, /GitHub's rate limit is reached .* Wait a minute/u, { "retry-after": "60" }],
    [403, /GitHub's rate limit is reached .* Wait a minute/u, { "x-ratelimit-remaining": "0" }]
  ] as ReadonlyArray<readonly [number, RegExp, Record<string, string>]>)("says what an exchange answer of %i means, without GitHub's own words", async (status, words, headers) => {
    const copilotFetch = createCopilotOAuthFetch({
      tokenManager: tokenSource(),
      compatBaseUrl: COMPAT,
      env: {},
      baseFetch: (async () => Response.json({ message: "words of the service" }, { status, headers })) as typeof fetch
    });
    const error = await copilotFetch(`${COMPAT}/chat/completions`).then(() => undefined, (thrown: Error) => thrown);
    const failure = error?.message ?? "";
    expect(failure).toMatch(words);
    expect(isTransientChatError(error)).toBe(false); // asked once: the same answer comes a second later
    expect(failure).not.toContain("words of the service");
    expect(failure).not.toContain(GITHUB_TOKEN);
  });

  it("ignores an exchange answer without a token and an endpoints.api that is not https", async () => {
    let answer: unknown = { expires_at: 1 };
    const chatUrls: string[] = [];
    const copilotFetch = createCopilotOAuthFetch({
      tokenManager: tokenSource(),
      compatBaseUrl: COMPAT,
      env: {},
      baseFetch: (async (input: string | URL | Request) => {
        if (String(input).endsWith("/copilot_internal/v2/token")) return json(answer);
        chatUrls.push(String(input));
        return json({ ok: true });
      }) as typeof fetch
    });
    await expect(copilotFetch(`${COMPAT}/chat/completions`)).rejects.toThrow(/Copilot API token/);
    answer = { token: "tid=session-2", expires_at: Math.floor(Date.now() / 1000) + 1800, endpoints: { api: "http://insecure.example" } };
    await copilotFetch(`${COMPAT}/chat/completions`);
    expect(chatUrls).toEqual([`${COMPAT}/chat/completions`]);
  });

  describe("a Claude model named as Anthropic does", () => {
    const REFUSED = { error: { message: "The requested model is not supported.", code: "model_not_supported" } };
    const copilot = (knows: readonly string[], env: NodeJS.ProcessEnv = {}) => {
      const asked: string[] = [];
      const copilotFetch = createCopilotOAuthFetch({
        tokenManager: tokenSource(),
        compatBaseUrl: COMPAT,
        env,
        baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input).endsWith("/copilot_internal/v2/token")) return json({ token: "tid=session-1", expires_at: Math.floor(Date.now() / 1000) + 1800 });
          const { model, messages } = JSON.parse(String(init?.body)) as { model: string; messages: unknown };
          expect(messages).toEqual(["hi"]);
          asked.push(model);
          return knows.includes(model) ? json({ ok: true }) : json(REFUSED, 400);
        }) as typeof fetch
      });
      const ask = async (model: string) => await copilotFetch(`${COMPAT}/chat/completions`, { method: "POST", body: JSON.stringify({ model, messages: ["hi"] }) });
      return { asked, ask };
    };

    it("is asked once more with Copilot's name for it, and from then on at once", async () => {
      const { asked, ask } = copilot(["claude-opus-5.5"]);
      expect((await ask("claude-opus-5-5")).status).toBe(200);
      expect((await ask("claude-opus-5-5")).status).toBe(200);
      expect(asked).toEqual(["claude-opus-5-5", "claude-opus-5.5", "claude-opus-5.5"]);
    });

    it("is not asked under a name the managed settings refuse", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-copilot-rule-"));
      try {
        const file = path.join(dir, "managed.json");
        setManagedSettingsSystemPathForTests(file);
        const at = async (rule: string) => {
          writeFileSync(file, JSON.stringify({ models: { denylist: [rule] } }), { mode: 0o600 });
          const { asked, ask } = copilot(["claude-opus-5.5"], { OMEGA_HOME: dir });
          return [(await ask("claude-opus-5-5")).status, ...asked];
        };
        expect(await at("claude-opus-5.5")).toEqual([400, "claude-opus-5-5"]);
        expect(await at("gpt-4o")).toEqual([200, "claude-opus-5-5", "claude-opus-5.5"]);
      } finally {
        setManagedSettingsSystemPathForTests(undefined);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps the refusal when Copilot has neither, and asks nothing else again", async () => {
      const { asked, ask } = copilot([]);
      const refused = await ask("claude-opus-9-9");
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual(REFUSED);
      for (const model of ["gpt-9-9", "claude-opus-5.5", "claude-opus-5", "claude-opus-4-20250514"]) await ask(model);
      expect(asked).toEqual(["claude-opus-9-9", "claude-opus-9.9", "gpt-9-9", "claude-opus-5.5", "claude-opus-5", "claude-opus-4-20250514"]);
    });
  });
});
