import "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runStandardDeviceCodeFlow } from "../auth/oauth.js";
import { gatewayLoginCommand } from "../gateway-cli-commands.js";
import { askDeviceServer } from "./device-poll.js";
import { runDeviceCodeLogin } from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS, type ConnectOAuthProviderConfig } from "./providers.js";

/**
 * While a device code waits for its approval, one lost connection or one server error does not end the sign-in. The
 * servers are stubs, and the clock moves only when the sign-in sleeps.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const pending = () => json({ error: "authorization_pending" }, 400);
const approved = () =>
  json({
    access_token: "device-access-token",
    refresh_token: "device-refresh-token",
    expires_in: 3600,
  });
const lost = (): Response => {
  throw new TypeError("fetch failed");
};
/** An answer whose connection is lost before its end. */
const cut = (status: number) => () =>
  new Response(
    new ReadableStream({
      start(body) {
        body.enqueue(new TextEncoder().encode('{"error":"authoriz'));
        body.error(new TypeError("terminated"));
      },
    }),
    { status },
  );
/** The page a hotel's network gives in place of every answer until the guest has signed in there. */
const hotel = () => new Response("<html>Welcome! Please sign in.</html>", { status: 200 });

const DEVICE_VENDORS = Object.values(CONNECT_OAUTH_PROVIDERS)
  .filter(
    (provider): provider is ConnectOAuthProviderConfig =>
      provider?.deviceAuthorizationUrl !== undefined,
  )
  .map((provider) => provider.vendor);

/** Runs the sign-in of `vendor` against `answers`, one per question; the last one repeats. */
async function signIn(vendor: string, answers: readonly (() => Response)[], signal?: AbortSignal) {
  const provider = (CONNECT_OAUTH_PROVIDERS as Record<string, ConnectOAuthProviderConfig>)[vendor]!;
  const openai = provider.deviceFlowStyle === "openai-deviceauth";
  const seen = { log: "", asked: 0, sleeps: [] as number[] };
  let clock = 0;
  const run = runDeviceCodeLogin({
    provider,
    ...(signal !== undefined ? { signal } : {}),
    now: () => clock,
    sleep: async (ms) => {
      seen.sleeps.push(ms);
      clock += ms;
    },
    log: (line) => {
      seen.log += line;
    },
    fetch: (async (url: unknown) => {
      if (String(url) === provider.deviceAuthorizationUrl) {
        return json({
          device_code: "dev-1",
          device_auth_id: "dev-1",
          user_code: "AB-12",
          verification_uri: "https://sign.example/device",
          expires_in: 600,
          interval: 5,
        });
      }
      if (openai && String(url) !== provider.deviceTokenUrl) return approved();
      const answer = answers[Math.min(seen.asked, answers.length - 1)]!;
      seen.asked += 1;
      const response = answer();
      return openai && response.ok
        ? json({ authorization_code: "c", code_verifier: "v" })
        : response;
    }) as typeof fetch,
  });
  return { result: await run, seen };
}

describe("a device sign-in that gets no answer", () => {
  it("covers every provider with a device code", () => {
    expect(DEVICE_VENDORS).toEqual(
      expect.arrayContaining([
        "github-copilot",
        "xai",
        "qwen",
        "moonshot",
        "huggingface",
        "opencode",
        "openai",
      ]),
    );
  });

  it.each(DEVICE_VENDORS)(
    "%s: goes on asking after a lost connection, a 503 page and a 429",
    async (vendor) => {
      const page = (status: number) => () => new Response("<html>busy</html>", { status });
      const { result, seen } = await signIn(vendor, [
        pending,
        lost,
        page(503),
        page(429),
        pending,
        approved,
      ]);
      expect(result.accessToken.reveal()).toBe("device-access-token");
      expect(seen.asked).toBe(6);
      // Said once, and not again while it lasts.
      expect(
        seen.log.split("did not answer. Omega keeps asking until the code expires."),
      ).toHaveLength(2);
    },
  );

  it.each(DEVICE_VENDORS.filter((vendor) => vendor !== "openai"))(
    "%s: goes on asking after an answer that was cut short or is a page",
    async (vendor) => {
      const { result, seen } = await signIn(vendor, [cut(400), pending, cut(200), hotel, approved]);
      expect(result.accessToken.reveal()).toBe("device-access-token");
      expect(seen.asked).toBe(5);
    },
  );

  it("asks less often while nothing answers, and at the usual pace again after an answer", async () => {
    const { seen } = await signIn("xai", [pending, lost, lost, lost, lost, pending, approved]);
    expect(seen.sleeps).toEqual([5000, 10_000, 20_000, 30_000, 30_000, 5000]);
  });

  it("stops when the code expires, and says it was the connection", async () => {
    await expect(signIn("xai", [pending, lost])).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("the server did not answer"),
    });
  });

  it("an answer still counts under a server error status, and another refusal still ends it at once", async () => {
    await expect(
      signIn("xai", [() => json({ error: "access_denied" }, 500)]),
    ).rejects.toMatchObject({ vendor: { code: "access_denied" } });
    await expect(
      signIn("xai", [() => json({ error: "invalid_client" }, 401)]),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("OpenAI's own waiting answer is still an answer, and a decline ends the sign-in", async () => {
    const waiting = () => json({ error: { code: "not_yet" } }, 403);
    expect((await signIn("openai", [waiting, waiting, approved])).result.accessToken.reveal()).toBe(
      "device-access-token",
    );
    await expect(
      signIn("openai", [waiting, () => json({ error: { code: "access_denied" } }, 403)]),
    ).rejects.toMatchObject({ code: "refused_by_vendor" });
  });

  it("a cancel ends it even while nothing answers", async () => {
    const controller = new AbortController();
    const cancelled = signIn(
      "xai",
      [
        () => {
          controller.abort();
          return lost();
        },
      ],
      controller.signal,
    );
    await expect(cancelled).rejects.toMatchObject({ name: "OAuthLoginCancelledError" });
  });

  it("a cancel ends the question that is on its way, not only the wait for its answer", async () => {
    const controller = new AbortController();
    let ended = false;
    const asked = askDeviceServer(
      (signal) =>
        new Promise((_answer, reject) => {
          signal.addEventListener("abort", () => {
            ended = true;
            reject(signal.reason);
          });
        }),
      controller.signal,
    ).catch((error: unknown) => error);
    controller.abort();
    await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 1000))]);
    expect(ended).toBe(true);
    expect(await asked).toBe(controller.signal.reason);
  });
});

describe("the other device sign-ins", () => {
  let home: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    if (home !== undefined) rmSync(home, { recursive: true, force: true });
  });
  const env = () =>
    ({
      OMEGA_HOME: (home = mkdtempSync(path.join(tmpdir(), "omega-device-poll-"))),
    }) as NodeJS.ProcessEnv;

  it("`omega login --provider … --device` goes on asking", async () => {
    const answers = [
      pending,
      lost,
      () => new Response("busy", { status: 503 }),
      () => json({ error: "server_error" }, 503),
      () => json({ error: "slow" }, 429),
      cut(400),
      cut(200),
      hotel,
      approved,
    ];
    const result = await runStandardDeviceCodeFlow({
      provider: "github-copilot",
      deviceAuthorizationUrl: "https://sign.example/device",
      tokenUrl: "https://sign.example/token",
      clientId: "test-client",
      env: env(),
      sleep: async () => undefined,
      fetchImpl: (async (url: unknown) =>
        String(url).endsWith("/device")
          ? json({
              device_code: "d",
              user_code: "AB-12",
              verification_uri: "https://sign.example/device",
            })
          : answers.shift()!()) as typeof fetch,
    });
    expect(result.summary.connected).toBe(true);
    expect(answers).toHaveLength(0);
  });

  it("the Gateway's device sign-in asks again when a question gets no answer in time", async () => {
    // Only the first question is over its time; the next ones have theirs.
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(
      AbortSignal.abort(new DOMException("too slow", "TimeoutError")),
    );
    let asked = 0;
    const code = await gatewayLoginCommand(
      ["--device", "--gateway-url", "https://gateway.example", "--no-open", "--json"],
      {
        stdout: { write: () => true },
        stderr: { write: () => true },
        env: env(),
        sleep: async () => undefined,
        fetchImpl: (async (url: unknown, init?: RequestInit) => {
          if (!String(url).endsWith("/device/poll"))
            return json({
              deviceCode: "d",
              userCode: "AB-12",
              verificationUri: "https://gateway.example/device",
              expiresIn: 600,
              interval: 1,
            });
          asked += 1;
          init?.signal?.throwIfAborted();
          return json({
            status: "approved",
            accessToken: "gateway-token",
            user: { id: "u", name: "Someone", email: "someone@example.com" },
            org: { id: "o", name: "Org", plan: "Free" },
          });
        }) as typeof fetch,
      },
    );
    expect({ code, asked }).toEqual({ code: 0, asked: 2 });
  });

  it("the Gateway's device sign-in goes on asking", async () => {
    const answers = [
      () => json({ status: "authorization_pending" }, 202),
      lost,
      () => new Response("busy", { status: 503 }),
      cut(200),
      hotel,
      () =>
        json({
          status: "approved",
          accessToken: "gateway-token",
          user: { id: "u", name: "Someone", email: "someone@example.com" },
          org: { id: "o", name: "Org", plan: "Free" },
        }),
    ];
    let out = "";
    const code = await gatewayLoginCommand(
      ["--device", "--gateway-url", "https://gateway.example", "--no-open", "--json"],
      {
        stdout: { write: (text: string) => Boolean((out += text)) },
        stderr: { write: () => true },
        env: env(),
        sleep: async () => undefined,
        fetchImpl: (async (url: unknown) => {
          if (String(url).endsWith("/device/poll")) return answers.shift()!();
          return json({
            deviceCode: "d",
            userCode: "AB-12",
            verificationUri: "https://gateway.example/device",
            expiresIn: 600,
            interval: 1,
          });
        }) as typeof fetch,
      },
    );
    expect(out).toContain('"ok": true');
    expect(code).toBe(0);
    expect(answers).toHaveLength(0);
  });
});
