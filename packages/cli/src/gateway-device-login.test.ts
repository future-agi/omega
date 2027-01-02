/** The sign-in to the gateway without a screen: what it saves, and that a stop saves nothing, whatever the gateway says afterwards. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadGatewayAuth } from "./gateway-auth-store.js";
import { gatewayAddress, gatewayDeviceLogin, gatewayKeyLogin } from "./gateway-device-login.js";

const GATEWAY = "http://127.0.0.1:9";
const WHO = {
  user: { id: "u1", email: "anna@example.com", name: "Anna" },
  org: { id: "o1", name: "Acme", plan: "team" },
};
const STARTED = {
  deviceCode: "device-1",
  userCode: "WDJB-MJHT",
  verificationUri: `${GATEWAY}/device`,
  expiresIn: 60,
  interval: 1,
};
const answer = (status: number, body: unknown = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const YES = answer.bind(null, 200, {
  status: "approved",
  accessToken: "session-1",
  tokenType: "Bearer",
  ...WHO,
  balanceUsd: 12.4,
});

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "gateway-login-"));
  env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A gateway that answers each poll with the next of `polls`; the last one stays. */
const gateway = (...polls: (() => Response | Promise<Response>)[]) => {
  let asked = 0;
  const fetchImpl = vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith("/device/start")
      ? answer(200, STARTED)
      : await polls[Math.min(asked++, polls.length - 1)]!(),
  );
  return { fetchImpl: fetchImpl as unknown as typeof fetch, asked: () => asked };
};

describe("the sign-in to the gateway with a code", () => {
  it("names the code, waits for the yes and saves the sign-in", async () => {
    const { fetchImpl, asked } = gateway(
      () => answer(202),
      () => answer(202),
      YES,
    );
    const onStarted = vi.fn();
    const done = await gatewayDeviceLogin({
      gatewayUrl: GATEWAY,
      env,
      fetchImpl,
      onStarted,
      sleep: async () => undefined,
    });
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userCode: "WDJB-MJHT" }),
    );
    expect(asked()).toBe(4); // three times for the yes, and once for the models of this gateway
    expect(done).toMatchObject({
      kind: "signed-in",
      balanceUsd: 12.4,
      saved: { user: { email: "anna@example.com" }, authMode: "device" },
    });
    expect(loadGatewayAuth(env)?.accessToken).toBe("session-1");
  });

  it("a yes that comes after the stop is not saved, and nobody waits for it", async () => {
    const stop = new AbortController();
    let sayYes = (): void => undefined;
    const late = new Promise<Response>((resolve) => {
      sayYes = () => resolve(YES());
    });
    const { fetchImpl } = gateway(() => late);
    const login = gatewayDeviceLogin({
      gatewayUrl: GATEWAY,
      env,
      fetchImpl,
      signal: stop.signal,
      onStarted: () => void setTimeout(() => stop.abort(), 10),
    });
    await expect(login).resolves.toEqual({ kind: "stopped" }); // the gateway has not answered yet
    sayYes();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(loadGatewayAuth(env)).toBeUndefined();
  });

  it("a stop in the same moment as the yes wins, and one between two questions ends the waiting", async () => {
    const stop = new AbortController();
    const { fetchImpl } = gateway(() => {
      stop.abort();
      return YES();
    });
    await expect(
      gatewayDeviceLogin({
        gatewayUrl: GATEWAY,
        env,
        fetchImpl,
        signal: stop.signal,
        onStarted: () => undefined,
      }),
    ).resolves.toEqual({ kind: "stopped" });
    const between = new AbortController();
    const waiting = gateway(() => answer(202));
    const login = gatewayDeviceLogin({
      gatewayUrl: GATEWAY,
      env,
      fetchImpl: waiting.fetchImpl,
      signal: between.signal,
      onStarted: () => undefined,
      sleep: async () => {
        between.abort();
        await new Promise(() => undefined);
      },
    });
    await expect(login).resolves.toEqual({ kind: "stopped" });
    expect(waiting.asked()).toBe(1);
    expect(loadGatewayAuth(env)).toBeUndefined();
  });

  it.each([
    ["expired", 410],
    ["refused", 400],
  ])("says that the code is %s", async (kind, status) => {
    const { fetchImpl } = gateway(() => answer(status));
    await expect(
      gatewayDeviceLogin({ gatewayUrl: GATEWAY, env, fetchImpl, onStarted: () => undefined }),
    ).resolves.toEqual({ kind });
  });

  it("ignores a cross-origin authUrl returned during initial device login", async () => {
    const { fetchImpl } = gateway(() =>
      answer(200, {
        status: "approved",
        accessToken: "session-cross-origin",
        tokenType: "Bearer",
        authUrl: "https://evil.example.com/auth",
        gatewayUrl: "https://inference.example.com",
        ...WHO,
      }),
    );
    const done = await gatewayDeviceLogin({
      gatewayUrl: GATEWAY,
      env,
      fetchImpl,
      onStarted: () => undefined,
      sleep: async () => undefined,
    });
    expect(done).toMatchObject({
      kind: "signed-in",
      saved: {
        authUrl: GATEWAY,
        gatewayUrl: "https://inference.example.com",
      },
    });
    expect(loadGatewayAuth(env)?.authUrl).toBe(GATEWAY);
  });
});

describe("the sign-in to the gateway with a key", () => {
  it("saves a key that the gateway knows, and no other", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!new Headers(init?.headers).get("authorization")?.endsWith("good-key"))
        return answer(401);
      return String(url).endsWith("/v1/key")
        ? answer(404)
        : answer(200, {
            authenticated: true,
            ...WHO,
            plan: "team",
            balanceUsd: 1,
            monthlySpendUsd: 0,
            data: { x: 1 },
          });
    }) as unknown as typeof fetch;
    await expect(
      gatewayKeyLogin({ gatewayUrl: GATEWAY, env, key: "bad-key", fetchImpl }),
    ).rejects.toThrow(/^Unauthorized/u);
    expect(loadGatewayAuth(env)).toBeUndefined();
    await expect(
      gatewayKeyLogin({ gatewayUrl: GATEWAY, env, key: "good-key", fetchImpl }),
    ).resolves.toMatchObject({ kind: "signed-in", saved: { authMode: "api_key" } });
    expect(gatewayAddress(env)).toBe(GATEWAY);
  });

  it("is not saved after a stop", async () => {
    const stop = new AbortController();
    const fetchImpl = (async () => {
      stop.abort();
      return answer(200, {
        authenticated: true,
        ...WHO,
        plan: "team",
        balanceUsd: 1,
        monthlySpendUsd: 0,
      });
    }) as unknown as typeof fetch;
    await expect(
      gatewayKeyLogin({
        gatewayUrl: GATEWAY,
        env,
        key: "good-key",
        fetchImpl,
        signal: stop.signal,
      }),
    ).resolves.toEqual({ kind: "stopped" });
    expect(loadGatewayAuth(env)).toBeUndefined();
  });
});
