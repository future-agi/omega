/**
 * The sign-in to the Future AGI gateway, without a word on the screen: `omega login --device` and `omega login --api-key` print around it,
 * and the chat shows it on a card.
 */
import {
  DEFAULT_GATEWAY_URL,
  loadGatewayAuth,
  normalizeGatewayUrl,
  resolveGatewayAuthUrl,
  saveGatewayAuth,
  type StoredGatewayAuth,
} from "./gateway-auth-store.js";
import {
  fetchGatewayWhoami,
  gatewayMonthlyQuota,
  pollGatewayDeviceAuth,
  startGatewayDeviceAuth,
  type GatewayCatalogModel,
  type GatewayDeviceStartResponse,
} from "./gateway-client.js";

/**
 * The auth/gateway server that a sign-in goes to when nobody names one:
 * `OMEGA_AUTH_URL` / `OMEGA_GATEWAY_URL` / `AGENTCC_BASE_URL`, else the stored `authUrl`
 * (never overwritten by an inference-only `gatewayUrl`), else legacy `gatewayUrl`, else Future AGI's default.
 */
export function gatewayAddress(env: NodeJS.ProcessEnv): string {
  const fromEnv =
    env["OMEGA_AUTH_URL"]?.trim() ||
    env["OMEGA_GATEWAY_URL"]?.trim() ||
    env["AGENTCC_BASE_URL"]?.trim();
  if (fromEnv) return normalizeGatewayUrl(fromEnv);
  const stored = loadGatewayAuth(env);
  return stored?.authUrl || stored?.gatewayUrl || DEFAULT_GATEWAY_URL;
}

/** What was saved, where, and the credit that the gateway named. */
export interface GatewaySignedIn {
  readonly kind: "signed-in";
  readonly saved: StoredGatewayAuth;
  readonly authPath: string;
  readonly balanceUsd: number | undefined;
  /** The model that this gateway begins with, when it lists one of Omega's defaults. */
  readonly first: GatewayCatalogModel | undefined;
}

export type GatewayDeviceLogin =
  GatewaySignedIn | { readonly kind: "expired" | "refused" | "no-answer" | "stopped" };

interface GatewayLoginOptions {
  readonly gatewayUrl: string;
  /** Optional explicit Omega auth server URL hosting `/v1/auth/device/*` (defaults to `gatewayUrl`). */
  readonly authUrl?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

export interface GatewayDeviceLoginOptions extends GatewayLoginOptions {
  /** The address and the code are there. */
  readonly onStarted: (started: GatewayDeviceStartResponse) => void | Promise<void>;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Stops the waiting. A yes that comes after it is not saved. */
  readonly signal?: AbortSignal | undefined;
}

/** Asked at every sign-in anew: another account can have other models. */
async function firstModel({
  env,
  fetchImpl,
}: GatewayLoginOptions): Promise<GatewayCatalogModel | undefined> {
  const saved = loadGatewayAuth(env);
  if (saved === undefined) return undefined;
  const { askGatewayForFirst } = await import("./chat/gateway-first-model.js");
  return await askGatewayForFirst({ ...saved, env, fetchImpl });
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What `work` gives, or undefined as soon as `signal` says stop: nobody waits for an answer that is no longer wanted. */
async function unlessStopped<Result>(
  work: Promise<Result>,
  signal: AbortSignal | undefined,
): Promise<{ readonly given: Result } | undefined> {
  if (signal === undefined) return { given: await work };
  let stop = (): void => undefined;
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  work.catch(() => undefined); // it may fail after the stop, when nobody listens
  const first = await Promise.race([work.then((given) => ({ given })), stopped]).finally(() =>
    signal.removeEventListener("abort", stop),
  );
  return signal.aborted ? undefined : first; // also when its answer came in the same moment
}

/** Asks the gateway for a code and waits until somebody says yes to it in a browser. Throws when the gateway gives none. */
export async function gatewayDeviceLogin(
  options: GatewayDeviceLoginOptions,
): Promise<GatewayDeviceLogin> {
  const { gatewayUrl, env, signal, sleep = wait } = options;
  const now = options.now ?? Date.now;
  const authBaseUrl = normalizeGatewayUrl(options.authUrl ?? gatewayUrl);
  const fetchImpl = options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {};
  const existingAuth = loadGatewayAuth(env);
  const existingDeviceId =
    existingAuth !== undefined && resolveGatewayAuthUrl(existingAuth) === authBaseUrl
      ? existingAuth.deviceId
      : undefined;
  const begun = await unlessStopped(
    startGatewayDeviceAuth({ gatewayUrl: authBaseUrl, authUrl: authBaseUrl, ...fetchImpl }),
    signal,
  );
  if (begun === undefined) return { kind: "stopped" };
  const started = begun.given;
  await options.onStarted(started);
  const everyMs = options.pollIntervalMs ?? started.interval * 1000;
  const pollIntervalMs = Number.isFinite(everyMs) && everyMs >= 10 ? everyMs : 1000;
  const longestMs = options.timeoutMs ?? started.expiresIn * 1000;
  const deadline = now() + (Number.isFinite(longestMs) && longestMs > 0 ? longestMs : 600_000);
  while (now() < deadline) {
    const answer = await unlessStopped(
      pollGatewayDeviceAuth({
        gatewayUrl: authBaseUrl,
        authUrl: authBaseUrl,
        deviceCode: started.deviceCode,
        ...(existingDeviceId !== undefined ? { deviceId: existingDeviceId } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...fetchImpl,
      }),
      signal,
    );
    if (answer === undefined) return { kind: "stopped" };
    const polled = answer.given;
    if (polled.status === "approved") {
      const monthlyQuota = gatewayMonthlyQuota(
        polled.monthlyLimitUsd,
        polled.monthlySpendUsd,
        polled.monthlyLimitSource,
      );
      // Keep `authUrl` pointing at the auth server; pin `polled.authUrl` to the same origin as `authBaseUrl`.
      let polledSameOriginAuthUrl: string | undefined;
      if (polled.authUrl !== undefined) {
        try {
          const candidate = normalizeGatewayUrl(polled.authUrl);
          if (new URL(candidate).origin === new URL(authBaseUrl).origin) {
            polledSameOriginAuthUrl = candidate;
          }
        } catch {
          polledSameOriginAuthUrl = undefined;
        }
      }
      const resolvedAuthUrl = polledSameOriginAuthUrl ?? authBaseUrl;
      const resolvedGatewayUrl = normalizeGatewayUrl(
        polled.gatewayUrl ?? polled.inferenceUrl ?? gatewayUrl,
      );
      const resolvedDeviceId = polled.deviceId ?? existingDeviceId;
      const resolvedExpiresAt =
        polled.expiresAt ??
        (polled.expiresIn !== undefined &&
        Number.isFinite(polled.expiresIn) &&
        polled.expiresIn > 0
          ? new Date(now() + polled.expiresIn * 1000).toISOString()
          : undefined);
      const resolvedRefreshExpiresAt =
        polled.refreshExpiresAt ??
        (polled.refreshExpiresIn !== undefined &&
        Number.isFinite(polled.refreshExpiresIn) &&
        polled.refreshExpiresIn > 0
          ? new Date(now() + polled.refreshExpiresIn * 1000).toISOString()
          : undefined);
      const authPath = saveGatewayAuth(
        {
          gatewayUrl: resolvedGatewayUrl,
          authUrl: resolvedAuthUrl,
          authMode: "device",
          accessToken: polled.accessToken,
          ...(polled.refreshToken !== undefined ? { refreshToken: polled.refreshToken } : {}),
          ...(resolvedDeviceId !== undefined ? { deviceId: resolvedDeviceId } : {}),
          ...(polled.familyId !== undefined ? { familyId: polled.familyId } : {}),
          user: polled.user,
          org: polled.org,
          ...(polled.balanceUsd !== undefined ? { cachedBalanceUsd: polled.balanceUsd } : {}),
          ...(polled.monthlySpendUsd !== undefined
            ? { cachedMonthlySpendUsd: polled.monthlySpendUsd }
            : {}),
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {}),
          ...(resolvedExpiresAt !== undefined ? { expiresAt: resolvedExpiresAt } : {}),
          ...(resolvedRefreshExpiresAt !== undefined
            ? { refreshExpiresAt: resolvedRefreshExpiresAt }
            : {}),
          ...(options.now !== undefined ? { savedAt: new Date(now()).toISOString() } : {}),
        },
        env,
      );
      return {
        kind: "signed-in",
        saved: loadGatewayAuth(env)!,
        authPath,
        balanceUsd: polled.balanceUsd,
        first: await firstModel(options),
      };
    }
    if (polled.status === "expired") return { kind: "expired" };
    if (polled.status === "invalid" || polled.status === "device_limit_exceeded") {
      return { kind: "refused" };
    }
    if ((await unlessStopped(sleep(pollIntervalMs), signal)) === undefined)
      return { kind: "stopped" };
  }
  return { kind: "no-answer" };
}

/** Asks the gateway whose key this is, and saves it. Throws, and saves nothing, when it does not know the key or does not answer. */
export async function gatewayKeyLogin(
  options: GatewayLoginOptions & {
    readonly key: string;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<GatewaySignedIn | { readonly kind: "stopped" }> {
  const { gatewayUrl, env, key, signal } = options;
  const answer = await unlessStopped(
    fetchGatewayWhoami({
      gatewayUrl,
      accessToken: key,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    }),
    signal,
  );
  if (answer === undefined) return { kind: "stopped" };
  const whoami = answer.given;
  const monthlyQuota = gatewayMonthlyQuota(
    whoami.monthlyLimitUsd,
    whoami.monthlySpendUsd,
    whoami.monthlyLimitSource,
  );
  const authPath = saveGatewayAuth(
    {
      gatewayUrl: whoami.gatewayUrl ?? gatewayUrl,
      authMode: "api_key",
      accessToken: key,
      user: whoami.user,
      org: whoami.org,
      cachedBalanceUsd: whoami.balanceUsd,
      cachedMonthlySpendUsd: whoami.monthlySpendUsd,
      ...(monthlyQuota !== undefined ? { monthlyQuota } : {}),
      ...(whoami.topUpUrl !== undefined ? { topUpUrl: whoami.topUpUrl } : {}),
      ...(whoami.expiresAt !== undefined ? { expiresAt: whoami.expiresAt } : {}),
    },
    env,
  );
  return {
    kind: "signed-in",
    saved: loadGatewayAuth(env)!,
    authPath,
    balanceUsd: whoami.balanceUsd,
    first: await firstModel(options),
  };
}
