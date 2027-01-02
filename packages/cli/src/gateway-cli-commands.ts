import { defaultOpenBrowser } from "./open-browser.js";
import { CONNECT_VENDORS, vendorEnvApiKey, vendorForBackend } from "./connect/vendor-metadata.js";
import { configuredOAuthProviderIds } from "./connect/providers.js";
import { knownVendorTokens, loginTarget, looksLikePastedCredential, resolveVendorArgument, twoVendorsRefusal, UNKNOWN_VENDOR_EXIT_CODE } from "./connect/vendor-argument.js"; import { closestProviderNames } from "./provider-name-refusal.js";
import { isUnusedClaudeToken } from "./connect/store.js";
import { getProviderCredential, maskSecret, normalizeProviderId, removeGatewayCredentialOnly, scrubAuthKeyringBackup } from "./auth/keyring.js";
import {
  loadGatewayAuth,
  loadGatewayAuthStrict,
  normalizeGatewayUrl,
  redactGatewayAuth,
  resolveGatewayAuthPath,
  resolveGatewayAuthUrl,
  updateStoredGatewayBalance,
  type StoredGatewayAuth
} from "./gateway-auth-store.js";
import {
  ensureFreshGatewayAuth,
  fetchGatewayCredits,
  fetchGatewayWhoami,
  gatewayMonthlyQuota,
  logoutGatewaySession
} from "./gateway-client.js";
import { gatewayAddress, gatewayDeviceLogin, gatewayKeyLogin } from "./gateway-device-login.js";
import { gatewayLoginRefusal, savedGatewayLoginRefusal } from "./gateway-rules.js";

export interface GatewayCliIo {
  readonly stdout: { write(value: string): boolean };
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly isTty?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The processes above this one; read when absent. */
  readonly ancestry?: CommandOrigin["ancestry"];
  readonly onDeviceCode?: (info: {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
  }) => void | Promise<void>;
}

function writeOut(io: GatewayCliIo, text: string): void {
  io.stdout.write(text);
}

function writeErr(io: GatewayCliIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length);
      return val.length > 0 ? val : undefined;
    }
    if (arg === flag) {
      const candidate = args[i + 1];
      if (candidate === undefined || candidate.startsWith("-")) return undefined;
      return candidate;
    }
  }
  return undefined;
}

function resolveGatewayUrlFromArgs(args: readonly string[], env: NodeJS.ProcessEnv): string {
  const fromFlag = valueAfter(args, "--auth-url") ?? valueAfter(args, "--gateway-url");
  if (fromFlag) return normalizeGatewayUrl(fromFlag);
  return gatewayAddress(env);
}

/** Why the saved login is not sent to `address`: a tool call named it, and the login was saved for another one. */
function loginRefusal(args: readonly string[], address: string, own: string, io: GatewayCliIo): string | undefined {
  if (address === normalizeGatewayUrl(own)) return undefined;
  const named = valueAfter(args, "--gateway-url") !== undefined ? "--gateway-url" : "OMEGA_GATEWAY_URL";
  return addressRefusal("Future AGI login", named, io);
}

function resolveGatewayEnvToken(env: NodeJS.ProcessEnv): string | undefined {
  const candidate = env["AGENTCC_API_KEY"]?.trim() || env["OMEGA_GATEWAY_API_KEY"]?.trim();
  return candidate && candidate.length > 0 ? candidate : undefined;
}

/**
 * Decides whether `omega login <args...>` should run the Future AGI AI Gateway product login
 * (device code / API key / gateway URL) instead of the legacy BYOK vendor login (`omega login openai`).
 */
export function shouldRouteToGatewayLogin(args: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  // `omega login bedrock --device`: the device code is the one of AWS.
  if (ownCliOfArgs(args) !== undefined) return false;
  if (hasFlag(args, "--gateway-url") || hasFlag(args, "--auth-url")) {
    return true;
  }
  // `omega login openai --device`, `--api-key <key> --vendor openai`: a provider login, not the gateway's.
  const target = loginTarget(args, env);
  if (target !== undefined) {
    return target === "gateway";
  }
  // `--device` alone is the Gateway device login; with `--oauth` it is a vendor OAuth flag.
  if (hasFlag(args, "--device") && !hasFlag(args, "--oauth")) {
    return true;
  }
  // `omega login --api-key <key>` with no BYOK vendor targets Future AGI Gateway.
  if (valueAfter(args, "--api-key") !== undefined) {
    return true;
  }
  // If `OMEGA_GATEWAY_URL` is configured and no vendor was named, route bare `omega login` to Gateway.
  if (args.length === 0 && Boolean(env["OMEGA_GATEWAY_URL"]?.trim())) {
    return true;
  }
  return false;
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** `omega login [--api-key <key> | --device | --gateway-url <url>]` */
export async function gatewayLoginCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");

  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega login [--device | --api-key <key>] [--gateway-url <url>] [--json]",
        "",
        "Sign in to Future AGI AI Gateway (stores credentials in ~/.omega/auth.json with 0600 permissions):",
        "  omega login --device                     Browser device-code login (default)",
        "  omega login --api-key <key>              Authenticate with a Future AGI Gateway API key",
        "  omega login --gateway-url <url>          Target a specific Future AGI Gateway URL",
        "  omega login <vendor>                     Connect a BYOK model vendor (openai, anthropic, google, ...)",
        ""
      ].join("\n")
    );
    return 0;
  }

  const gatewayUrl = resolveGatewayUrlFromArgs(args, env); const elsewhere = twoVendorsRefusal(["--provider", "future-agi", ...args], env)?.trimEnd();
  const apiKey = valueAfter(args, "--api-key"); if (elsewhere !== undefined) { if (json) writeOut(io, `${JSON.stringify({ ok: false, error: elsewhere })}\n`); else writeErr(io, `${elsewhere}\n`); return UNKNOWN_VENDOR_EXIT_CODE; }
  const refusal = gatewayLoginRefusal(env, valueAfter(args, "--org"));
  if (refusal !== undefined) {
    if (json) writeOut(io, `${JSON.stringify({ ok: false, blockedByManagedSettings: true, error: refusal })}\n`);
    else writeErr(io, `${refusal}\n`);
    return 2;
  }

  if (apiKey !== undefined) {
    try {
      const done = await gatewayKeyLogin({ gatewayUrl, key: apiKey, env, fetchImpl: io.fetchImpl });
      if (done.kind === "stopped") return 1; // nobody stops this one
      const { saved, authPath, balanceUsd } = done;
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: true, authPath, ...redactGatewayAuth(saved) }, null, 2)}\n`);
      } else {
        writeOut(
          io,
          [
            `✓ Logged in to Future AGI AI Gateway (${saved.gatewayUrl})`,
            `  Account : ${saved.user.name} <${saved.user.email}>`,
            `  Org     : ${saved.org.name} (${saved.org.plan} plan)`,
            `  Credits : ${formatUsd(balanceUsd ?? 0)} available`,
            `  Stored  : ${authPath} (mode 0600)`,
            ""
          ].join("\n")
        );
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        writeErr(io, `Login failed: ${msg}\n`);
        writeErr(io, "This form of omega login is for a key of the Future AGI gateway. For another vendor's key, name the vendor: omega login openai\n");
      }
      return 1;
    }
  }

  // Device-code login flow
  try {
    const pollEvery = valueAfter(args, "--poll-interval-ms");
    const longest = valueAfter(args, "--timeout-ms");
    const done = await gatewayDeviceLogin({
      gatewayUrl,
      authUrl: gatewayUrl,
      env,
      fetchImpl: io.fetchImpl,
      ...(io.now !== undefined ? { now: io.now } : {}),
      sleep: io.sleep,
      ...(pollEvery !== undefined ? { pollIntervalMs: Number(pollEvery) } : {}),
      ...(longest !== undefined ? { timeoutMs: Number(longest) } : {}),
      onStarted: async (started) => {
        if (!json) {
          writeOut(
            io,
            [
              "Future AGI AI Gateway — Device Login",
              `  1. Open: ${started.verificationUriComplete ?? started.verificationUri}`,
              `  2. Enter code: ${started.userCode}`,
              "  Waiting for approval...",
              ""
            ].join("\n")
          );
        }

        if (io.onDeviceCode) {
          await io.onDeviceCode({
            deviceCode: started.deviceCode,
            userCode: started.userCode,
            verificationUri: started.verificationUriComplete ?? started.verificationUri
          });
        }

        if (!hasFlag(args, "--no-open") && (io.isTty === true || io.openBrowser !== undefined)) {
          const opener = io.openBrowser ?? defaultOpenBrowser;
          await opener(started.verificationUriComplete ?? started.verificationUri);
        }
      }
    });
    if (done.kind === "signed-in") {
      const { saved, authPath, balanceUsd } = done;
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: true, authPath, ...redactGatewayAuth(saved) }, null, 2)}\n`);
      } else {
        writeOut(
          io,
          [
            `✓ Logged in as ${saved.user.name} <${saved.user.email}> (${saved.org.name} · ${saved.org.plan})`,
            ...(balanceUsd !== undefined ? [`  Credits : ${formatUsd(balanceUsd)} available`] : []),
            `  Gateway : ${saved.gatewayUrl}`,
            `  Stored  : ${authPath} (mode 0600)`,
            ""
          ].join("\n")
        );
      }
      return 0;
    }
    const msg = done.kind === "expired"
      ? "Device login code expired. Run `omega login --device` to try again."
      : done.kind === "refused"
        ? "Device login code was rejected or already consumed."
        : "Device login timed out waiting for approval.";
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `Login failed: ${msg}\n`);
    return 1;
  }
}

/**
 * Decides whether `omega logout <args...>` targets a model vendor or `--all` / `--claude-token`
 * instead of the bare Future AGI AI Gateway logout (`omega logout [--json]`).
 */
export function shouldRouteLogoutToAuth(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
  let afterDoubleDash = false;
  for (const [index, raw] of args.entries()) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (!afterDoubleDash && trimmed === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && trimmed.startsWith("-")) {
      const eq = trimmed.indexOf("=");
      const flag = eq > 0 ? trimmed.slice(0, eq) : trimmed;
      if (
        flag === "--all" ||
        flag === "--claude-token" ||
        flag === "--vendor" ||
        flag === "--provider"
      ) {
        return true;
      }
      const bare = flag.startsWith("--") ? flag.slice(2) : "";
      if (bare.length > 0 && eq < 0 && (vendorForBackend(bare) !== undefined || configured.has(bare))) {
        return true;
      }
      continue;
    }
    if (afterDoubleDash && trimmed.startsWith("-")) {
      continue;
    }
    if (!afterDoubleDash && isWordOfUnknownLogoutFlag(args, index, env)) continue;
    if (normalizeProviderId(trimmed) !== "future-agi") {
      return true;
    }
  }
  return false;
}

const GATEWAY_LOGOUT_KNOWN_FLAGS = new Set(["--json", "--help", "-h", "--yes", "-y"]);

/**
 * Whether `args[index]` is a word after an option that logout does not have, as `bad.json` in `omega logout --spec bad.json`.
 * 1.9.0 passed over both and signed out of the gateway, and so does this. A word that names a sign-in, or is within a typo
 * of one, is never passed over: it must not end another sign-in than the one meant.
 */
function isWordOfUnknownLogoutFlag(args: readonly string[], index: number, env: NodeJS.ProcessEnv): boolean {
  const flag = args[index - 1]?.trim() ?? "";
  const word = args[index]?.trim() ?? "";
  if (!flag.startsWith("-") || flag === "--" || flag.includes("=") || GATEWAY_LOGOUT_KNOWN_FLAGS.has(flag)) return false;
  if (word.length === 0 || word.startsWith("-")) return false;
  if (vendorForBackend(word) !== undefined || normalizeProviderId(word) !== undefined) return false;
  const names = [...knownVendorTokens(env), "gateway", "future-agi", "custom"].map((name) => ({ name }));
  return closestProviderNames(word, names).length === 0;
}

function formatUnknownLogoutFlag(flag: string): string {
  const bare = flag.replace(/^-+/, "");
  if (flag.length <= 32 && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(flag) && !looksLikePastedCredential(bare)) {
    return flag;
  }
  return "(not shown)";
}

/** `omega logout [--json]` */
export async function gatewayLogoutCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega logout [--json]",
        "",
        "Sign out of Future AGI AI Gateway, revoke the active session, and remove local ~/.omega/auth.json.",
        ""
      ].join("\n")
    );
    return 0;
  }
  for (const [index, arg] of args.entries()) {
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    if (!GATEWAY_LOGOUT_KNOWN_FLAGS.has(arg)) {
      const word = isWordOfUnknownLogoutFlag(args, index + 1, io.env ?? process.env) ? " and the word after it" : "";
      writeErr(
        io,
        `Warning: ignoring unrecognized logout option ${formatUnknownLogoutFlag(arg)}${word}. Run \`omega logout --help\` for supported flags.\n`
      );
    }
  }
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  let existing: StoredGatewayAuth | undefined;
  try {
    existing = loadGatewayAuthStrict(env);
  } catch (error) {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    const msg = `Could not read auth store (${resolveGatewayAuthPath(env)}): ${detail}`;
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, error: msg })}\n`);
    } else {
      writeErr(io, `${msg}\n`);
    }
    return 1;
  }

  if (!existing) {
    try {
      scrubAuthKeyringBackup("future-agi", env);
    } catch (error) {
      const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
      const msg = `Could not update auth store backup (${resolveGatewayAuthPath(env)}.bak): ${detail}`;
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, error: msg })}\n`);
      } else {
        writeErr(io, `${msg}\n`);
      }
      return 1;
    }
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: true, loggedOut: false, message: "Not logged in." })}\n`);
    } else {
      writeOut(io, "Not currently logged in to Future AGI AI Gateway.\n");
    }
    return 0;
  }

  const revokedRemote = await logoutGatewaySession({
    gatewayUrl: existing.gatewayUrl,
    authUrl: resolveGatewayAuthUrl(existing),
    accessToken: existing.accessToken,
    ...(existing.refreshToken !== undefined ? { refreshToken: existing.refreshToken } : {}),
    ...(existing.deviceId !== undefined ? { deviceId: existing.deviceId } : {}),
    ...(existing.expiresAt !== undefined ? { expiresAt: existing.expiresAt } : {}),
    ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
  });
  let removedLocal = false;
  try {
    removedLocal = removeGatewayCredentialOnly(env);
  } catch (error) {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    const msg = `Could not update auth store (${resolveGatewayAuthPath(env)}): ${detail}`;
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, revokedRemote, removedLocal: false, error: msg })}\n`);
    } else {
      writeErr(io, `${msg}\n`);
    }
    return 1;
  }
  try {
    scrubAuthKeyringBackup("future-agi", env);
  } catch (error) {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    const msg = `Could not update auth store backup (${resolveGatewayAuthPath(env)}.bak): ${detail}`;
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, revokedRemote, removedLocal, error: msg })}\n`);
    } else {
      writeErr(io, `${msg}\n`);
    }
    return 1;
  }

  if (json) {
    writeOut(io, `${JSON.stringify({ ok: true, loggedOut: true, revokedRemote, removedLocal })}\n`);
  } else {
    writeOut(
      io,
      `✓ Logged out from ${existing.org.name} (${existing.user.email}). Local credentials removed.\n`
    );
    if (!revokedRemote) {
      writeErr(
        io,
        "Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server.\n"
      );
    }
  }
  return 0;
}

/** `omega whoami [--gateway-url <url>] [--json]` */
export async function gatewayWhoamiCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega whoami [--gateway-url <url>] [--json]",
        "",
        "Show the authenticated Future AGI AI Gateway user, organization, plan, and live credit balance.",
        ""
      ].join("\n")
    );
    return 0;
  }
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  const stored = loadGatewayAuth(env);
  const envToken = stored === undefined ? resolveGatewayEnvToken(env) : undefined;
  const accessToken = stored?.accessToken ?? envToken;

  if (!accessToken) {
    const homes = savedProfileHomes(env);
    // With a saved profile a key in the main home counts too: a request sends it when the profile has none.
    const stores = keyStores(homes === undefined ? [savedKeyStore(env).dir] : [homes.own, homes.base], env);
    let store = stores[0]!.connectStore;
    const localProviders: Array<{
      readonly vendor: string;
      readonly source: "store" | "env";
      readonly authMode: string;
      readonly preview?: string;
      readonly envVar?: string;
    }> = [];
    const loaded = await Promise.all(stores.map(async ({ connectStore, providerStore }) =>
      ({ connectStore, providerStore, storedCreds: (await connectStore.load().catch(() => undefined))?.credentials ?? {} })));
    if (homes !== undefined) {
      const has = await Promise.all(loaded.map(async ({ storedCreds, providerStore }) =>
        Object.keys(storedCreds).length > 0 || ((await providerStore.list().catch(() => undefined))?.accounts.length ?? 0) > 0));
      if (!has[0] && has[1]) store = stores[1]!.connectStore; // the one that the lines below name
      noteSavedProfileHome(env, io.stderr ?? process.stderr);
    }
    vendors: for (const vendor of CONNECT_VENDORS) {
      for (const { storedCreds, providerStore } of loaded) {
      const cred = Object.hasOwn(storedCreds, vendor) ? storedCreds[vendor] : undefined;
      // With another server in the environment and a key beside it, the key is used and not the sign-in.
      if (cred !== undefined && !isUnusedClaudeToken(vendor, cred.authMode) && !(cred.authMode === "oauth" && keyGoesToOtherServer(vendor, env, cred.meta))) {
        localProviders.push({
          vendor,
          source: "store",
          authMode: cred.authMode,
          preview: cred.secret.preview()
        });
        continue vendors;
      }
      const accounts = (await providerStore.accountsFor(vendor).catch(() => [])).filter((a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1");
      if (accounts.length > 0) {
        localProviders.push({
          vendor,
          source: "store",
          authMode: "apiKey",
          preview: "****"
        });
        continue vendors;
      }
      }
      const authId = normalizeProviderId(vendor);
      const keyringCred = authId !== undefined ? getProviderCredential(authId, env) : undefined;
      if (keyringCred !== undefined && !isUnusedClaudeToken(vendor, keyringCred.authMethod === "oauth_pkce" || keyringCred.authMethod === "oauth_device" ? "oauth" : "apiKey")) {
        localProviders.push({
          vendor,
          source: "store",
          authMode: keyringCred.authMethod,
          preview: maskSecret(keyringCred.accessToken)
        });
        continue;
      }
      const envKey = vendorEnvApiKey(vendor, env);
      if (envKey !== undefined) {
        localProviders.push({
          vendor,
          source: "env",
          authMode: "apiKey",
          envVar: envKey.envVar
        });
      }
    }
    if (localProviders.length > 0) {
      if (json) {
        writeOut(
          io,
          `${JSON.stringify({
            authenticated: true,
            mode: "local-providers",
            gatewayAuthenticated: false,
            storePath: store.file,
            providers: localProviders
          }, null, 2)}\n`
        );
      } else {
        const summary = localProviders
          .map((p) => (p.source === "store" ? `${p.vendor} (${p.authMode}, stored ${p.preview ?? "****"})` : `${p.vendor} (env ${p.envVar})`))
          .join(", ");
        writeOut(
          io,
          [
            "Local model auth (no Future AGI Gateway session):",
            `  Providers  : ${summary}`,
            `  Auth store : ${store.file}`,
            "Run `omega auth status` for full details, or `omega login --api-key <gateway-key>` to sign in to Future AGI Gateway.",
            ""
          ].join("\n")
        );
      }
      return 0;
    }
    if (json) {
      writeOut(io, `${JSON.stringify({ authenticated: false, gatewayAuthenticated: false, providers: [] })}\n`);
    } else {
      writeOut(
        io,
        "Not logged in (no model providers or Future AGI Gateway session configured).\n" +
          "Run `omega setup` or `omega login <vendor> --api-key` to connect a model, or `omega login --api-key <gateway-key>` for Future AGI Gateway.\n"
      );
    }
    return 1;
  }

  const gatewayUrl = valueAfter(args, "--gateway-url")
    ? normalizeGatewayUrl(valueAfter(args, "--gateway-url"))
    : env["OMEGA_GATEWAY_URL"]?.trim()
      ? normalizeGatewayUrl(env["OMEGA_GATEWAY_URL"])
      : stored?.gatewayUrl ?? resolveGatewayUrlFromArgs(args, env);
  const refusal = stored === undefined ? undefined : loginRefusal(args, gatewayUrl, stored.gatewayUrl, io);
  if (refusal !== undefined) {
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: refusal })}\n`);
    else writeErr(io, `${refusal}\n`);
    return 1;
  }

  const forbidden = savedGatewayLoginRefusal(env);
  if (forbidden !== undefined) {
    if (json) writeOut(io, `${JSON.stringify({ authenticated: false, blockedByManagedSettings: true, error: forbidden })}\n`);
    else writeErr(io, `${forbidden}\n`);
    return 2;
  }
  try {
    let activeStored = stored;
    let activeToken = accessToken;
    let activeGatewayUrl = gatewayUrl;
    if (activeStored !== undefined) {
      const refreshed = await ensureFreshGatewayAuth(activeStored, {
        env,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.now !== undefined ? { now: io.now } : {})
      });
      if (refreshed.accessToken !== activeStored.accessToken) {
        activeStored = refreshed;
        activeToken = refreshed.accessToken;
        if (!valueAfter(args, "--gateway-url") && !env["OMEGA_GATEWAY_URL"]?.trim()) {
          activeGatewayUrl = refreshed.gatewayUrl;
        }
      }
    }
    const authUrl = activeStored !== undefined ? resolveGatewayAuthUrl(activeStored) : undefined;
    const callWhoami = (token: string, url: string) =>
      fetchGatewayWhoami({
        gatewayUrl: url,
        ...(authUrl !== undefined ? { authUrl } : {}),
        accessToken: token,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
      });
    let live: Awaited<ReturnType<typeof fetchGatewayWhoami>>;
    try {
      live = await callWhoami(activeToken, activeGatewayUrl);
    } catch (firstErr) {
      if (
        activeStored !== undefined &&
        activeStored.authMode === "device" &&
        activeStored.refreshToken !== undefined &&
        activeStored.deviceId !== undefined &&
        firstErr instanceof Error &&
        firstErr.message.startsWith("Unauthorized:")
      ) {
        const rotated = await ensureFreshGatewayAuth(activeStored, {
          env,
          ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
          ...(io.now !== undefined ? { now: io.now } : {}),
          forceRefresh: true
        });
        activeStored = rotated;
        activeToken = rotated.accessToken;
        if (!valueAfter(args, "--gateway-url") && !env["OMEGA_GATEWAY_URL"]?.trim()) {
          activeGatewayUrl = rotated.gatewayUrl;
        }
        live = await callWhoami(activeToken, activeGatewayUrl);
      } else {
        throw firstErr;
      }
    }
    const monthlyQuota = gatewayMonthlyQuota(live.monthlyLimitUsd, live.monthlySpendUsd, live.monthlyLimitSource);
    if (activeStored !== undefined) {
      updateStoredGatewayBalance(
        {
          balanceUsd: live.balanceUsd,
          monthlySpendUsd: live.monthlySpendUsd,
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {})
        },
        env
      );
    }
    const payload = {
      authenticated: true,
      gatewayUrl: live.gatewayUrl ?? activeGatewayUrl,
      ...(activeStored?.authUrl !== undefined ? { authUrl: activeStored.authUrl } : {}),
      authMode: activeStored?.authMode ?? "api_key",
      user: live.user,
      org: live.org,
      plan: live.plan,
      balanceUsd: live.balanceUsd,
      monthlySpendUsd: live.monthlySpendUsd,
      ...(live.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: live.monthlyLimitUsd } : {}),
      ...(live.monthlyLimitSource !== undefined ? { monthlyLimitSource: live.monthlyLimitSource } : {}),
      ...(live.topUpUrl !== undefined ? { topUpUrl: live.topUpUrl } : {}),
      ...(live.bundleStatus !== undefined ? { bundleStatus: live.bundleStatus } : {})
    };
    if (json) {
      writeOut(io, `${JSON.stringify(payload, null, 2)}\n`);
    } else {
      writeOut(
        io,
        [
          `${live.user.name} <${live.user.email}>`,
          `  Organization : ${live.org.name} (${live.plan} plan)`,
          `  Gateway      : ${payload.gatewayUrl}`,
          `  Credits      : ${formatUsd(live.balanceUsd)} remaining (monthly spend: ${formatUsd(live.monthlySpendUsd)})`,
          ...(live.bundleStatus !== undefined ? formatBundleStatusLines(live.bundleStatus).map((line) => `  ${line}`) : []),
          ""
        ].join("\n")
      );
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) {
      writeOut(io, `${JSON.stringify({ authenticated: false, error: msg })}\n`);
    } else {
      writeErr(io, `Session check failed: ${msg}\n`);
    }
    return 1;
  }
}

/** `omega credits [--gateway-url <url>] [--json]` */
export async function gatewayCreditsCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega credits [--gateway-url <url>] [--json]",
        "",
        "Show live Future AGI AI Gateway credit balance, monthly spend, top-up URL, and recent transactions.",
        ""
      ].join("\n")
    );
    return 0;
  }
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  const stored = loadGatewayAuth(env);
  const envToken = stored === undefined ? resolveGatewayEnvToken(env) : undefined;
  const accessToken = stored?.accessToken ?? envToken;

  if (!accessToken) {
    const msg = "Not logged in to Future AGI AI Gateway. Run `omega login --api-key <gateway-key>` first.";
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  const gatewayUrl = valueAfter(args, "--gateway-url")
    ? normalizeGatewayUrl(valueAfter(args, "--gateway-url"))
    : env["OMEGA_GATEWAY_URL"]?.trim()
      ? normalizeGatewayUrl(env["OMEGA_GATEWAY_URL"])
      : stored?.gatewayUrl ?? resolveGatewayUrlFromArgs(args, env);
  const refusal = stored === undefined ? undefined : loginRefusal(args, gatewayUrl, stored.gatewayUrl, io);
  if (refusal !== undefined) {
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: refusal })}\n`);
    else writeErr(io, `${refusal}\n`);
    return 1;
  }

  const forbidden = savedGatewayLoginRefusal(env);
  if (forbidden !== undefined) {
    if (json) writeOut(io, `${JSON.stringify({ ok: false, blockedByManagedSettings: true, error: forbidden })}\n`);
    else writeErr(io, `${forbidden}\n`);
    return 2;
  }
  try {
    let activeStored = stored;
    let activeToken = accessToken;
    let activeGatewayUrl = gatewayUrl;
    if (activeStored !== undefined) {
      const refreshed = await ensureFreshGatewayAuth(activeStored, {
        env,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.now !== undefined ? { now: io.now } : {})
      });
      if (refreshed.accessToken !== activeStored.accessToken) {
        activeStored = refreshed;
        activeToken = refreshed.accessToken;
        if (!valueAfter(args, "--gateway-url") && !env["OMEGA_GATEWAY_URL"]?.trim()) {
          activeGatewayUrl = refreshed.gatewayUrl;
        }
      }
    }
    const authUrl = activeStored !== undefined ? resolveGatewayAuthUrl(activeStored) : undefined;
    const callCredits = (token: string, url: string) =>
      fetchGatewayCredits({
        gatewayUrl: url,
        ...(authUrl !== undefined ? { authUrl } : {}),
        accessToken: token,
        env,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
      });
    let credits: Awaited<ReturnType<typeof fetchGatewayCredits>>;
    try {
      credits = await callCredits(activeToken, activeGatewayUrl);
    } catch (firstErr) {
      if (
        activeStored !== undefined &&
        activeStored.authMode === "device" &&
        activeStored.refreshToken !== undefined &&
        activeStored.deviceId !== undefined &&
        firstErr instanceof Error &&
        firstErr.message.startsWith("Unauthorized:")
      ) {
        const rotated = await ensureFreshGatewayAuth(activeStored, {
          env,
          ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
          ...(io.now !== undefined ? { now: io.now } : {}),
          forceRefresh: true
        });
        activeStored = rotated;
        activeToken = rotated.accessToken;
        if (!valueAfter(args, "--gateway-url") && !env["OMEGA_GATEWAY_URL"]?.trim()) {
          activeGatewayUrl = rotated.gatewayUrl;
        }
        credits = await callCredits(activeToken, activeGatewayUrl);
      } else {
        throw firstErr;
      }
    }
    const monthlyQuota = gatewayMonthlyQuota(credits.monthlyLimitUsd, credits.monthlySpendUsd, credits.monthlyLimitSource);
    if (activeStored !== undefined) {
      updateStoredGatewayBalance(
        {
          balanceUsd: credits.balanceUsd,
          monthlySpendUsd: credits.monthlySpendUsd,
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {})
        },
        env
      );
    }
    if (json) {
      writeOut(io, `${JSON.stringify(credits, null, 2)}\n`);
    } else {
      const orgLabel = stored?.org.name ?? credits.orgId;
      const lines = [
        `Future AGI Gateway Credits — ${orgLabel}${credits.plan !== "" ? ` (${credits.plan} plan)` : ""}`,
        `  Balance       : ${formatUsd(credits.balanceUsd)} ${credits.currency}`,
        ...(credits.monthlySpendUsd !== undefined ? [`  Monthly spend : ${formatUsd(credits.monthlySpendUsd)}`] : []),
        ...(credits.monthlyLimitUsd !== undefined
          ? [`  Monthly limit : ${formatUsd(credits.monthlyLimitUsd)} (${credits.monthlySpendUsd !== undefined ? `${formatUsd(Math.max(0, credits.monthlyLimitUsd - credits.monthlySpendUsd))} remaining · ` : ""}${credits.monthlyLimitSource ?? "Gateway cap"})`]
          : []),
        ...(credits.bundleStatus !== undefined ? formatBundleStatusLines(credits.bundleStatus).map((line) => `  ${line}`) : []),
        `  Top up        : ${credits.topUpUrl}`
      ];
      if (credits.transactions.length > 0) {
        lines.push("", "  Recent transactions:");
        for (const tx of credits.transactions.slice(0, 8)) {
          const sign = tx.amountUsd >= 0 ? "+" : "-";
          const detail = tx.model ?? tx.note ?? tx.type;
          lines.push(`    ${tx.createdAt.slice(0, 19).replace("T", " ")}  ${sign}${formatUsd(Math.abs(tx.amountUsd))}  ${detail}${tx.balanceAfterUsd !== undefined ? `  (bal ${formatUsd(tx.balanceAfterUsd)})` : ""}`);
        }
      }
      lines.push("");
      writeOut(io, lines.join("\n"));
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `Credits check failed: ${msg}\n`);
    return 1;
  }
}

/**
 * What a script gets for `omega logout <vendor>` and `omega logout --all`: nothing is removed, and the commands that do
 * either job are named. 1.9.0 signed out of the gateway there, so a script that means the gateway must not lose a saved
 * key instead. Undefined for a person at a terminal, for the help, and for a word that `omega auth logout` refuses anyway.
 */
function scriptLogoutRefusal(args: readonly string[], io: GatewayCliIo): string | undefined {
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  const terminal = io.isTty === true && (io.stdout as { readonly isTTY?: boolean }).isTTY === true;
  if ((terminal && !json && !ciEnvironment(env)) || hasFlag(args, "--help") || hasFlag(args, "-h")) return undefined;
  const named = resolveVendorArgument(args, undefined, env);
  let target: string | undefined;
  if (hasFlag(args, "--all")) target = "--all";
  else if (args.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token="))) target = "--claude-token";
  else if (named.kind === "vendor") target = named.vendor;
  else if (named.kind === "unknown" && named.token.trim().toLowerCase() === "custom") target = "custom";
  if (target === undefined) return undefined;
  const removes = target === "--all" ? "remove every saved key and sign-in, the gateway's too" : target === "--claude-token" ? "remove the saved Claude token" : `remove the saved ${target} key or sign-in`;
  return `omega logout ${target} runs only for a person at a terminal, without --json. Nothing was removed or signed out.\nTo sign out of the Future AGI Gateway, run: omega logout gateway\nTo ${removes}, run: omega auth logout ${target}`;
}

/** Top-level `omega logout <args...>` dispatch: routes vendor/`--all`/`--claude-token` to `authCommand`, else gateway logout. */
export async function runCliLogoutCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (shouldRouteLogoutToAuth(args, io.env ?? process.env)) {
    const refusal = scriptLogoutRefusal(args, io);
    if (refusal !== undefined) {
      if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, error: refusal })}\n`);
      else writeErr(io, `${refusal}\n`);
      return 2;
    }
    const { authCommand } = await import("./auth-command.js");
    return await authCommand(["logout", ...args], {
      stdout: io.stdout,
      ...(io.stderr !== undefined ? { stderr: io.stderr } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.isTty !== undefined ? { isTty: io.isTty } : {}),
      ...(io.fetchImpl !== undefined ? { fetch: io.fetchImpl } : {})
    });
  }
  return await gatewayLogoutCommand(args, io);
}
import { keyStores, noteSavedProfileHome, savedKeyStore, savedProfileHomes } from "./chat/key-stores.js"; // appended so no line above moves
import { ciEnvironment } from "./cli-headless-exit.js";
import { keyGoesToOtherServer } from "./connect/own-address.js";
import type { CommandOrigin } from "./connect/inside-omega.js";
import { addressRefusal } from "./connect/saved-key-address.js";
import { ownCliOfArgs } from "./connect/own-cli.js";
import { formatBundleStatusLines } from "./bundle-status.js";
