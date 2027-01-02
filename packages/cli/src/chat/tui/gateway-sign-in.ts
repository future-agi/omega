/** The sign-in to the Future AGI gateway inside the chat: a code for the browser, or a key of the gateway. Nothing of it is printed. */
import { gatewayLoginRefusal } from "../../gateway-rules.js";
import { knownSecretValues } from "../../connect/known-secret-values.js";
import type { ModelProvider } from "@omega/core";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../../gateway-auth-store.js";
import type { GatewaySignedIn } from "../../gateway-device-login.js";
import { priceInWords } from "../gateway-first-model.js";
import { resolveGatewayDefault } from "../previous-default-model.js";
import type { OAuthLoginGate } from "./oauth-login-relay.js";
import type { PendingLoginInfo } from "./pending-login.js";
import type { TuiModelOption, TuiOAuthLoginResult, TuiOAuthLoginWaitHooks } from "./types.js";

/** The gateway as the list of models and the sign-ins name it. */
export const GATEWAY_VENDOR = "gateway";
export const GATEWAY_NAME = "Future AGI";

export interface GatewaySignInHost {
  readonly env: NodeJS.ProcessEnv;
  /** One sign-in at a time, and the way to stop it. */
  readonly gate: OAuthLoginGate;
  readonly openBrowser: (url: string) => unknown;
  /** The sign-in is saved: what the chat knew about an older one no longer holds (may refresh MCP bridges). */
  readonly onSaved: () => void | Promise<void>;
}

export interface GatewaySignIn {
  /** `asksKey`: this gateway has no sign-in in a browser, so a key of it is needed. */
  browser(hooks?: TuiOAuthLoginWaitHooks): Promise<TuiOAuthLoginResult>;
  /** Asks exactly the gateway that the card named, `goesTo`, whose key this is. `keyRefused`: the field can be asked again. */
  key(key: string, goesTo: string): Promise<TuiOAuthLoginResult & { readonly keyRefused?: true }>;
  /** Where a key goes to, for the person who is about to paste one. */
  address(): Promise<string>;
}

/**
 * The gateway in the list of models, once somebody has signed in to it here. It begins with the model that a new start takes there.
 * Undefined after a sign-out.
 */
export function signedInGateway(env: NodeJS.ProcessEnv): TuiModelOption | undefined {
  const saved = loadGatewayAuth(env);
  if (saved === undefined) return undefined;
  const there = { ...env, OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(saved.gatewayUrl) };
  const nameOnly = (id: string) => ({ id }) as unknown as ModelProvider; // only the name of the model is asked for here
  return {
    vendor: GATEWAY_VENDOR,
    label: GATEWAY_NAME,
    defaultModel:
      saved.defaultModel ??
      (env["OMEGA_MODEL"]?.trim() ||
        resolveGatewayDefault(there, () => undefined, nameOnly, true).model),
    configured: true,
    via: "connect",
  };
}

/** The word that is said about a sign-in that has worked. */
const signedInAs = (email: string): string =>
  `Signed in to ${GATEWAY_NAME}${email.includes("@") ? ` as ${email}` : ""}.`;
const hostOf = (address: string): string =>
  URL.canParse(address) ? new URL(address).host : address;

export function createGatewaySignIn({
  env,
  gate,
  openBrowser,
  onSaved,
}: GatewaySignInHost): GatewaySignIn {
  const login = async () => await import("../../gateway-device-login.js");
  const waiting: PendingLoginInfo = { vendor: GATEWAY_VENDOR, label: GATEWAY_NAME, flow: "device" };
  const cancelled = (): TuiOAuthLoginResult => ({
    ok: false,
    cancelled: true,
    reason: "Stopped. Nothing was changed.",
  });
  const signedIn = async ({ saved, first }: GatewaySignedIn): Promise<TuiOAuthLoginResult> => {
    await knownSecretValues(env).catch(() => undefined); // from here on it is masked wherever it comes up
    void Promise.resolve(onSaved()).catch(() => undefined);
    const price =
      first === undefined || first.id !== signedInGateway(env)?.defaultModel
        ? undefined
        : priceInWords(first);
    return {
      ok: true,
      vendor: GATEWAY_VENDOR,
      says: signedInAs(saved.user.email),
      ...(price !== undefined ? { price } : {}),
    };
  };
  /** Holds the one place for a sign-in while `work` runs. */
  const alone = async <Result>(
    work: (signal: AbortSignal) => Promise<Result>,
  ): Promise<Result | TuiOAuthLoginResult> => {
    const refusal = gatewayLoginRefusal(env, undefined) ?? gate.begin(GATEWAY_NAME);
    if (refusal !== undefined) return { ok: false, reason: refusal };
    try {
      return await work(gate.signal()!);
    } finally {
      gate.end();
    }
  };
  return {
    address: async () => (await login()).gatewayAddress(env),
    browser: async (hooks) =>
      await alone(async (signal) => {
        const { gatewayAddress, gatewayDeviceLogin } = await login();
        const gatewayUrl = gatewayAddress(env);
        try {
          const done = await gatewayDeviceLogin({
            gatewayUrl,
            env,
            signal,
            onStarted: (started) => {
              const page = started.verificationUriComplete ?? started.verificationUri;
              hooks?.onProceed?.();
              hooks?.onWaiting?.(waiting);
              hooks?.card?.code({
                userCode: started.userCode,
                verificationUri: started.verificationUri,
                verificationUriComplete: page,
                expiresIn: started.expiresIn,
              });
              void Promise.resolve(openBrowser(page)).catch(() => undefined); // without a browser the card has the address
            },
          });
          switch (done.kind) {
            case "signed-in":
              return await signedIn(done);
            case "stopped":
              return cancelled();
            case "refused":
              return {
                ok: false,
                reason: `${GATEWAY_NAME} said no to this code. Nothing was changed.`,
              };
            default:
              return {
                ok: false,
                timedOut: true,
                reason: "The code ran out before somebody signed in. Nothing was changed.",
              };
          }
        } catch (error) {
          if (signal.aborted) return cancelled();
          const isUnavailable =
            error instanceof Error &&
            error.message.startsWith("Gateway device login is not available");
          return isUnavailable
            ? { ok: false, asksKey: `${hostOf(gatewayUrl)} has no sign-in in the browser.` }
            : {
                ok: false,
                reason: `${hostOf(gatewayUrl)} did not answer, so nothing was changed. Check the network.`,
              };
        }
      }),
    key: async (key, gatewayUrl) =>
      await alone(async (signal) => {
        const { gatewayKeyLogin } = await login();
        try {
          const done = await gatewayKeyLogin({ gatewayUrl, env, key, signal });
          return done.kind === "stopped" ? cancelled() : await signedIn(done);
        } catch (error) {
          if (signal.aborted) return cancelled();
          const isRefused =
            error instanceof Error && /^Unauthorized|\(HTTP 40[0-3]\)/u.test(error.message);
          return isRefused
            ? {
                ok: false,
                keyRefused: true as const,
                reason: `${GATEWAY_NAME} does not accept this key. Nothing was saved. Paste it again.`,
              }
            : {
                ok: false,
                keyRefused: true as const,
                reason: `${hostOf(gatewayUrl)} did not answer, so the key was not checked and not saved.`,
              };
        }
      }),
  };
}
