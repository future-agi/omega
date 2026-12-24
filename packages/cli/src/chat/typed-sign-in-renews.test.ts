import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { type ConnectVendor, OmegaConnectStore } from "../connect/store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { formatModelWithoutBackendMessage, resolveChatBackend } from "./backend-resolution.js";
import { createProfile, setActiveProfile } from "./profiles.js";

/** Every vendor with a sign-in that is renewed, and a model of it. */
const VENDORS: readonly (readonly [ConnectVendor, string, string?])[] = [
  ["anthropic", "claude-sonnet-5-5"],
  ["digitalocean", "gpt-oss-120b"],
  ["github-copilot", "gpt-6-luna"],
  ["gitlab", "duo-chat"],
  ["google", "gemini-3.5-flash-lite"],
  ["huggingface", "openai/gpt-oss-120b"],
  ["moonshot", "kimi-for-coding"],
  ["openai", "gpt-6-luna"],
  ["openai", "gpt-6-luna", "openai/codex/gpt-6-luna"],
  ["opencode", "gpt-6-luna"],
  ["qwen", "qwen3.8-max"],
  ["xai", "grok-4.5"],
];
const HOUR = 3_600_000;
const secret = (value: string) => new RedactedSecret(value, "test");

/** `--model <vendor>/<model>` with a sign-in that ran out, against `--backend <vendor>`. Every request goes to a stub. */
describe("a sign-in found by a typed vendor/model is renewed as --backend renews it", () => {
  let home: string;
  let sent: string[];
  let refuseRenewal: boolean;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-typed-renews-"));
    sent = [];
    refuseRenewal = false;
    vi.stubGlobal("fetch", fetchStub);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  const store = (dir = home) => new OmegaConnectStore({ dir, env: { OMEGA_HOME: dir } });
  const save = (vendor: ConnectVendor, expiresAt: number, dir = home) =>
    store(dir).setCredential({
      vendor,
      authMode: "oauth",
      secret: secret("run-out"),
      refreshToken: secret("refresh"),
      expiresAt,
      source: "login",
      meta: {
        oauthClientId: "client-of-the-login",
        ...(vendor === "openai" ? { chatgptAccountId: "acct_test" } : {}),
      },
    });

  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { hostname, pathname } = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body === undefined || init.body === null ? "" : String(init.body);
    if (body.includes("refresh_token")) {
      const renewal = /^\{/u.test(body)
        ? JSON.parse(body)
        : Object.fromEntries(new URLSearchParams(body));
      sent.push(
        `renew at ${hostname}${pathname} ${renewal.refresh_token} for ${renewal.client_id}`,
      );
      return refuseRenewal
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ access_token: "renewed", refresh_token: "next", expires_in: 3600 });
    }
    const key = headers.get("authorization")?.replace(/^(?:Bearer|token) /u, "") ?? "none";
    sent.push(
      `${hostname}${pathname} ${key} ${headers.get("anthropic-beta") ?? ""} ${headers.get("chatgpt-account-id") ?? ""} ${body}`,
    );
    if (key === "run-out") return Response.json({ error: { message: "expired" } }, { status: 401 });
    if (/copilot_internal|direct_access/u.test(pathname))
      return Response.json({
        token: "exchanged",
        expires_at: Date.now() / 1000 + 1500,
        headers: {},
      });
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  }) as typeof globalThis.fetch;

  /** Starts a chat, sends one message, and gives the error of it. */
  const ask = async (...args: string[]): Promise<string> => {
    const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const chat = await resolveChatBackend({ env, fetch: fetchStub }, args);
    if (!chat.ok) return chat.message;
    const request = { messages: [{ role: "user", content: "hi" }] };
    return await chat.provider.generate(request as never).then(
      () => "answered",
      (error: unknown) => String(error),
    );
  };
  const taken = () => sent.splice(0);

  for (const [vendor, model, typed = `${vendor}/${model}`] of VENDORS) {
    it(`${typed}: before it runs out, after a refusal, and when the renewal is refused`, async () => {
      for (const state of ["ran out", "refused early", "cannot be renewed"]) {
        refuseRenewal = state === "cannot be renewed";
        const expiresAt = Date.now() + (state === "refused early" ? HOUR : -HOUR);
        await save(vendor, expiresAt);
        const said = await ask("--backend", vendor, "--model", model);
        const expected = taken();
        await save(vendor, expiresAt);
        expect(await ask("--model", typed), state).toBe(said);
        expect(taken(), state).toEqual(expected);
        expect(
          expected.some((line) => line.startsWith("renew at")),
          state,
        ).toBe(true);
        const saved = (await store().load()).credentials[vendor];
        expect(saved?.secret.reveal(), state).toBe(refuseRenewal ? "run-out" : "renewed");
        expect(saved?.refreshToken?.reveal(), state).toBe(refuseRenewal ? "refresh" : "next");
        expect(saved?.meta?.oauthClientId, state).toBe("client-of-the-login");
        // The next start sends the renewed token and spends no second renewal.
        await ask("--model", typed);
        expect(
          taken().some((line) => line.startsWith("renew at")),
          state,
        ).toBe(refuseRenewal);
      }
    });
  }

  it("saves the renewed sign-in of an account where that account is", async () => {
    const accounts = new OmegaProviderStore({ dir: home, env: { OMEGA_HOME: home } });
    const material = {
      kind: "oauth" as const,
      access: secret("run-out"),
      refresh: secret("refresh"),
      expiresAt: Date.now() - HOUR,
    };
    const { id } = await accounts.addAccount({
      providerId: "xai",
      label: "one",
      authMethod: "oauth",
      material,
    });
    await ask("--model", "xai/grok-4.5");
    expect(taken().map((line) => line.split(" ").slice(0, 3).join(" "))).toEqual([
      "renew at auth.x.ai/oauth2/token",
      expect.stringMatching(/ renewed /u),
    ]);
    const saved = await accounts.resolveSecret(id);
    expect(
      saved?.kind === "oauth" ? [saved.access.reveal(), saved.refresh?.reveal()] : saved,
    ).toEqual(["renewed", "next"]);
    expect((await store().load()).credentials).toEqual({});
  });

  it("saves it in the home it was read from while a profile is saved", async () => {
    const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    createProfile({ env, name: "work" });
    setActiveProfile(env, "work");
    const own = path.join(home, "profiles", "work");
    mkdirSync(own, { recursive: true });
    const token = async (dir: string) => (await store(dir).load()).credentials.xai?.secret.reveal();
    await save("xai", Date.now() - HOUR);
    await ask("--model", "xai/grok-4.5");
    expect([await token(home), await token(own)]).toEqual(["renewed", undefined]);
    await save("xai", Date.now() - HOUR, home);
    await save("xai", Date.now() - HOUR, own);
    await ask("--model", "xai/grok-4.5");
    expect([await token(home), await token(own)]).toEqual(["run-out", "renewed"]);
  });
});

it("names the way in for vertex/<model>, as for bedrock/<model>", () => {
  expect(formatModelWithoutBackendMessage("vertex/gemini-3.5-flash")).toMatch(
    /Pass --backend vertex --model gemini-3\.5-flash\.$/u,
  );
  expect(formatModelWithoutBackendMessage("gemini-3.5-flash")).toMatch(
    /Pass --model <vendor>:gemini-3\.5-flash /u,
  );
});
