import "@omega/core";
import "./core-file-lock.js";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codeWorkerProviderFromArgs } from "../code-worker-provider-setup.js";
import { resolveConnectBackend } from "./backend.js";
import { RedactedSecret } from "./redacted-secret.js";
import { REUSE_SOURCE_FINGERPRINT_META } from "./reuse-sync.js";
import { asNewSignIn } from "./shared-renewal.js";
import { OmegaConnectStore, type ConnectCredential, type ConnectVendor } from "./store.js";

/**
 * Two windows of Omega on one sign-in. The provider is a stub that changes the refresh token at every renewal and
 * accepts each one once, as OpenAI, Anthropic, xAI and GitLab do. Each window has its own store object and its own
 * provider over the same files, which is all two processes share.
 */

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-shared-renewal-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const store = () => new OmegaConnectStore({ dir: home, env: {} as NodeJS.ProcessEnv });

function signIn(
  vendor: ConnectVendor,
  token: string,
  meta: Record<string, string> = {},
  expiresAt = Date.now() + 3_600_000,
): ConnectCredential {
  return {
    vendor,
    authMode: "oauth",
    secret: new RedactedSecret(`${token}-access`, `${vendor}-oauth`),
    refreshToken: new RedactedSecret(`${token}-refresh`, `${vendor}-refresh`),
    expiresAt,
    source: "login",
    meta: { ...(vendor.startsWith("openai") ? { chatgptAccountId: "acct-1" } : {}), ...meta },
  };
}

/** The provider: which access token it takes now, and which refresh token it changes next. */
function provider(first: string) {
  const live = {
    access: new Set<string>(),
    refresh: `${first}-refresh`,
    renewals: 0,
    refused: 0,
    usedBy: [] as string[],
  };
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    if (/refresh_token/.test(body) && !/"messages"|"input"/.test(body)) {
      const sent = body.startsWith("{")
        ? (JSON.parse(body) as { refresh_token: string }).refresh_token
        : new URLSearchParams(body).get("refresh_token");
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (sent !== live.refresh) {
        live.refused += 1;
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      live.renewals += 1;
      live.refresh = `renewed-${live.renewals}-refresh`;
      const access = `renewed-${live.renewals}-access`;
      live.access = new Set([access]);
      return new Response(
        JSON.stringify({ access_token: access, refresh_token: live.refresh, expires_in: 3600 }),
        { headers: { "content-type": "application/json" } },
      );
    }
    const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
    if (/token|direct_access/.test(String(url)) && !live.access.has(token))
      return new Response("{}", { status: 401 });
    if (!live.access.has(token))
      return new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 });
    live.usedBy.push(token);
    if (/anthropic/.test(String(url))) {
      return new Response(
        JSON.stringify({
          id: "m",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (/responses/.test(String(url))) {
      const done = {
        type: "response.completed",
        response: {
          id: "r",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(
      JSON.stringify({
        id: "c",
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  return { live, fetchImpl };
}

/** One Omega window: resolves its sign-in from the store once, as a chat does when it starts. */
async function openWindow(
  vendor: ConnectVendor,
  fetchImpl: typeof fetch,
  env: Record<string, string> = {},
): Promise<() => Promise<string>> {
  const resolved = await resolveConnectBackend({
    vendor,
    store: store(),
    env: env as NodeJS.ProcessEnv,
    fetch: fetchImpl,
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  return async () => {
    const answer = await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: resolved.model } as never,
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    });
    return JSON.stringify(answer);
  };
}

const VENDORS = ["openai", "anthropic", "xai"] as const;

describe("two windows on one sign-in when its token ends", () => {
  it.each(VENDORS)(
    "%s: the second window goes on with the token the first one renewed",
    async (vendor) => {
      await store().setCredential(signIn(vendor, "first"));
      const { live, fetchImpl } = provider("first");
      const [a, b] = [await openWindow(vendor, fetchImpl), await openWindow(vendor, fetchImpl)];
      expect(await a()).toContain("ok");
      expect(await b()).toContain("ok");
      expect(await b()).toContain("ok");
      expect(live).toMatchObject({ renewals: 1, refused: 0 });
      // The turn is over: nothing is left beside the store.
      expect(readdirSync(home).filter((name) => name.includes("renew"))).toEqual([]);
    },
  );

  it.each(VENDORS)(
    "%s: both ask at the same moment, and one renewal serves both",
    async (vendor) => {
      await store().setCredential(signIn(vendor, "first"));
      const { live, fetchImpl } = provider("first");
      const [a, b] = [await openWindow(vendor, fetchImpl), await openWindow(vendor, fetchImpl)];
      const answers = await Promise.all([a(), b()]);
      expect(answers.every((answer) => answer.includes("ok"))).toBe(true);
      expect(live).toMatchObject({ renewals: 1, refused: 0 });
    },
  );

  it("a window that slept through several renewals renews with the last stored refresh token", async () => {
    await store().setCredential(signIn("anthropic", "first"));
    const { live, fetchImpl } = provider("first");
    const [a, b] = [
      await openWindow("anthropic", fetchImpl),
      await openWindow("anthropic", fetchImpl),
    ];
    await a();
    const now = (await store().load()).credentials.anthropic!;
    await store().setCredential({ ...now, expiresAt: Date.now() - 1000 });
    live.access.clear();
    expect(await b()).toContain("ok");
    expect(live).toMatchObject({ renewals: 2, refused: 0 });
  });

  it("a renewed sign-in keeps its mark, so the windows still know each other", async () => {
    await store().setCredential(asNewSignIn(signIn("xai", "first")));
    const mark = (await store().load()).credentials.xai!.meta!["signInId"];
    const { fetchImpl } = provider("first");
    await (await openWindow("xai", fetchImpl))();
    const after = (await store().load()).credentials.xai!;
    expect(after.secret.reveal()).toBe("renewed-1-access");
    expect(mark).toMatch(/^[0-9a-f-]{36}$/);
    expect(after.meta!["signInId"]).toBe(mark);
  });
});

describe("a window never takes up a sign-in that is not its own", () => {
  const others: readonly (readonly [string, ConnectVendor, ConnectCredential])[] = [
    ["another OpenAI account", "openai", signIn("openai", "other", { chatgptAccountId: "acct-2" })],
    ["a new sign-in whose account is not known", "xai", asNewSignIn(signIn("xai", "other"))],
    [
      "another GitLab server",
      "gitlab",
      signIn("gitlab", "other", { gitlabInstanceUrl: "https://gitlab.other.example" }),
    ],
  ];
  it.each(others)("%s", async (_what, vendor, other) => {
    await store().setCredential(signIn(vendor, "first"));
    const { live, fetchImpl } = provider("first");
    const window = await openWindow(vendor, fetchImpl);
    await store().setCredential(other);
    live.access = new Set(["other-access"]);
    live.refresh = "spent-elsewhere";
    await expect(window()).rejects.toThrow();
    expect(live.usedBy).toEqual([]);
    expect((await store().load()).credentials[vendor]!.secret.reveal()).toBe("other-access");
  });

  it("a new sign-in to the same OpenAI account is taken up", async () => {
    await store().setCredential(signIn("openai", "first"));
    const { live, fetchImpl } = provider("spent-elsewhere");
    const window = await openWindow("openai", fetchImpl);
    const again = asNewSignIn(signIn("openai", "again"));
    await store().setCredential(again);
    live.access = new Set(["again-access"]);
    expect(await window()).toContain("ok");
    // The window's next renewal is saved as one of that sign-in.
    live.access.clear();
    live.refresh = "again-refresh";
    expect(await window()).toContain("ok");
    const saved = (await store().load()).credentials.openai!;
    expect(saved.secret.reveal()).toBe("renewed-1-access");
    expect(saved.meta!["signInId"]).toBe(again.meta!["signInId"]);
  });

  it("a colleague's sign-in to the same ChatGPT workspace is not", async () => {
    const memberToken = (user: string) =>
      new RedactedSecret(
        `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_user_id: user } })).toString("base64url")}.s`,
        "openai-oauth",
      );
    const mine = { ...signIn("openai", "first"), secret: memberToken("user-1") };
    await store().setCredential(mine);
    const { live, fetchImpl } = provider("first");
    const window = await openWindow("openai", fetchImpl);
    const colleague = { ...signIn("openai", "other"), secret: memberToken("user-2") };
    await store().setCredential(asNewSignIn(colleague));
    live.access = new Set([colleague.secret.reveal()]);
    expect(await window()).toContain("ok");
    expect(live.usedBy).toEqual(["renewed-1-access"]);
    // The same person again is.
    await store().setCredential(mine);
    live.refresh = "spent-elsewhere";
    const again = await openWindow("openai", fetchImpl);
    await store().setCredential(asNewSignIn(mine));
    live.access = new Set([mine.secret.reveal()]);
    expect(await again()).toContain("ok");
  });
});

describe("a sign-in reused from Claude Code", () => {
  /** What Claude Code's own file holds; Omega reads it again whenever a window opens. */
  const claudeCodeHolds = (token: string) => {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const signedIn = {
      accessToken: `${token}-access`,
      refreshToken: `${token}-refresh`,
      expiresAt: Date.now() + 3_600_000,
    };
    writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: signedIn }),
    );
  };
  const reused = (): ConnectCredential => ({ ...signIn("anthropic", "first"), source: "reuse" });
  const open = (fetchImpl: typeof fetch) => openWindow("anthropic", fetchImpl, { HOME: home });
  beforeEach(async () => {
    await store().acknowledgeTos("2026-01-01T00:00:00.000Z");
    claudeCodeHolds("first");
  });

  it.each([
    ["signed in with this Omega", asNewSignIn],
    ["stored by an earlier Omega", (credential: ConnectCredential) => credential],
  ])(
    "a window keeps its account when Claude Code changes to another one: %s",
    async (_how, stored) => {
      await store().setCredential(stored(reused()));
      const { live, fetchImpl } = provider("first");
      live.access = new Set(["first-access", "other-access"]);
      const a = await open(fetchImpl);
      await a();
      claudeCodeHolds("other");
      await (await open(fetchImpl))();
      live.access.delete("first-access");
      expect(await a()).toContain("ok");
      expect(live.usedBy).toEqual(["first-access", "other-access", "renewed-1-access"]);
      expect((await store().load()).credentials.anthropic!.secret.reveal()).toBe("other-access");
    },
  );

  it("also when an older Omega copied the other account and kept the mark", async () => {
    await store().setCredential(asNewSignIn(reused()));
    const { live, fetchImpl } = provider("first");
    const window = await open(fetchImpl);
    const { meta } = (await store().load()).credentials.anthropic!;
    await store().setCredential({
      ...signIn("anthropic", "other", { ...meta, [REUSE_SOURCE_FINGERPRINT_META]: "sha256:other" }),
      source: "reuse",
    });
    live.access = new Set(["other-access"]);
    expect(await window()).toContain("ok");
    expect(live.usedBy).toEqual(["renewed-1-access"]);
  });

  it("also when Claude Code was signed out as the window opened", async () => {
    await store().setCredential(asNewSignIn(reused()));
    writeFileSync(path.join(home, ".claude", ".credentials.json"), "{}");
    const { live, fetchImpl } = provider("first");
    const window = await open(fetchImpl);
    claudeCodeHolds("other");
    live.access = new Set(["other-access"]);
    await (await open(fetchImpl))();
    expect(await window()).toContain("ok");
    expect(live.usedBy).toEqual(["other-access", "renewed-1-access"]);
  });

  it("two windows still share one renewal", async () => {
    await store().setCredential(asNewSignIn(reused()));
    const { live, fetchImpl } = provider("first");
    const [a, b] = [await open(fetchImpl), await open(fetchImpl)];
    await Promise.all([a(), b()]);
    // A window that opens after the renewal shares the next one too.
    const c = await open(fetchImpl);
    live.access.clear();
    await a();
    await Promise.all([b(), c()]);
    expect(live).toMatchObject({ renewals: 2, refused: 0 });
  });
});

it("a renewal that an older Omega did first: the refused window goes on with that token", async () => {
  await store().setCredential(signIn("xai", "first"));
  const { live, fetchImpl } = provider("spent-elsewhere");
  // The older Omega does not wait for its turn: it stores its token while this window's renewal is on its way.
  const window = await openWindow("xai", (async (url: unknown, init?: RequestInit) => {
    if (String(init?.body ?? "").includes("first-refresh"))
      await store().setCredential(signIn("xai", "faster"));
    return await fetchImpl(url as string, init);
  }) as typeof fetch);
  live.access = new Set(["faster-access"]);
  expect(await window()).toContain("ok");
  expect(live).toMatchObject({ refused: 1, usedBy: ["faster-access"] });
  // The next renewal of this window starts from that token and is saved for the others.
  live.refresh = "faster-refresh";
  live.access.clear();
  expect(await window()).toContain("ok");
  expect((await store().load()).credentials.xai?.secret.reveal()).toBe("renewed-1-access");
});

it("a window that cannot save its renewed token goes on with it, never back to the stored one", async () => {
  await store().setCredential(signIn("xai", "first"));
  const { live, fetchImpl } = provider("first");
  const window = await openWindow("xai", fetchImpl);
  chmodSync(home, 0o500);
  try {
    for (let renewals = 1; renewals <= 2; renewals++) {
      live.access.clear();
      expect(await window()).toContain("ok");
      expect(live).toMatchObject({ renewals, refused: 0 });
    }
  } finally {
    chmodSync(home, 0o700);
  }
});

it("a code worker on the same account goes on with the token a window renewed", async () => {
  await store().setCredential(signIn("openai", "first"));
  const { live, fetchImpl } = provider("first");
  const window = await openWindow("openai", fetchImpl);
  const worker = await codeWorkerProviderFromArgs(
    ["--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"],
    {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "first-access",
        OMEGA_CODE_WORKER_OAUTH_REFRESH: "first-refresh",
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct-1",
      },
      connectStore: store(),
      fetch: fetchImpl,
    },
  );
  await window();
  const answer = await worker.generate({
    agent: { id: "a", name: "a", instructions: "", model: "omega-code-worker-model" } as never,
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  });
  expect(JSON.stringify(answer)).toContain("ok");
  expect(live).toMatchObject({ renewals: 1, refused: 0 });
});
