import { resolveOneKeyGateway } from "@omega/core";
import { gatewayCompletionsBaseUrl } from "./gateway-auth-store.js";
import { createInterface } from "node:readline";
import { defaultOpenBrowser } from "./open-browser.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import {
  OmegaConnectStore,
  isUnusedClaudeToken,
  type ConnectCredential,
  type ConnectVendor
} from "./connect/store.js";
import { CONNECT_VENDORS, defaultModelForVendor, resolveConnectBackend, vendorEnvApiKey, vendorForBackend } from "./connect/backend.js";
import { persistDefaultUserChatBackend } from "./chat/config.js";
import { CONNECT_OAUTH_PROVIDERS } from "./connect/providers.js";
import { localServerLine, resolveVendorArgument, UNKNOWN_VENDOR_EXIT_CODE, unknownVendorMessage, vendorListText, vendorNameFlag } from "./connect/vendor-argument.js";
import { runOAuthLogin, OAuthError } from "./connect/oauth-flow.js";
import { readCodexCredential } from "./connect/foreign-readers.js";
import type { ClaudeCodeBinaryLookup } from "@omega/code-worker-adapter";
import {
  NO_CLAUDE_BROWSER_LOGIN,
  UNUSED_CLAUDE_TOKEN_STATUS,
  claudeCodeStatusLine,
  claudeCodeSubscriptionRoute,
  confirmRemoveUnusedClaudeToken,
  readAnthropicConsoleKey,
  removeUnusedClaudeToken,
  replaceUnusedClaudeTokenWithApiKey,
  type ClaudeRouteContext
} from "./auth-claude-routes.js";

/** Minimal IO seam so tests drive auth/setup deterministically (no real stdin/TTY/browser/network). */
export interface AuthCommandIo {
  readonly stdout: { write(value: string): boolean };
  /** Where a refusal goes when the command exits non-zero; absent, it goes to `stdout` as before. */
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: OmegaConnectStore;
  /**
   * Reads one line (a pasted key / a y-n answer). Tests inject scripted answers. The subscription terms
   * question passes `opts.notice`, the unwrapped notice the question is about, so a surface that draws
   * its own card (the chat TUI) can show it there; the question text already contains it, wrapped.
   */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>;
  readonly isTty?: boolean;
  /**
   * Terminal width the subscription terms notice is wrapped to. Absent: the width of `stdout` when it is
   * a terminal; otherwise the notice is one unwrapped line, so a log or pipe never gets a fixed hard wrap.
   */
  readonly columns?: number;
  /** OAuth seams (injected by tests): browser opener, fetch, clock, and a direct callback driver. */
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Project/workspace root for setup flows that need chat config parity. */
  readonly workspaceRoot?: string;
  readonly autoCallback?: (authorizeUrl: string, redirectUri: string) => { code?: string; state?: string };
  /** Codex credential reader override (tests inject fixtures instead of the real file). */
  readonly readCodex?: typeof readCodexCredential;
  /**
   * Finds the user's Claude Code binary for the Claude subscription route (tests inject a fixed answer).
   * Omega never reads Claude Code's credentials.
   */
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
}

const VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS;

function writeOut(io: AuthCommandIo, text: string): void {
  io.stdout.write(text);
}

/** A refusal: standard error when the caller gave one (the `omega` binary does), so stdout stays the command's output. */
function writeErr(io: AuthCommandIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}

/**
 * Resolve the vendor for a command that WRITES the credential store.
 *
 * Returns the vendor, or `undefined` when the operator named one that does not exist — the caller
 * must then refuse before touching the store. An absent vendor is still the documented default.
 */
function vendorFromArgs(args: readonly string[]): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "unknown" ? undefined : resolved.kind === "vendor" ? resolved.vendor : "anthropic";
}

/** The token the operator typed in vendor position when it names no known vendor. */
function unknownVendorToken(args: readonly string[]): string | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "unknown" ? resolved.token : undefined;
}

// ONE shared readline interface for an entire interactive command. Creating + closing a fresh
// interface per prompt leaves stdin paused after the first close, so the next prompt's callback
// never fires (the `omega setup` hang). We reuse a single interface and close it once, in a finally.
let sharedRl: ReturnType<typeof createInterface> | undefined;
let sharedMuted = false;

function sharedInterface(): ReturnType<typeof createInterface> {
  if (sharedRl === undefined) {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Mask typed characters when sharedMuted is set; the callback writes the final newline on Enter.
    (rl as unknown as { _writeToOutput(value: string): void })._writeToOutput = (value: string) => {
      if (sharedMuted) {
        return;
      }
      process.stdout.write(value);
    };
    sharedRl = rl;
  }
  return sharedRl;
}

/** Real interactive line reader (masked input hides a pasted key). Reuses one shared interface. */
export async function readLine(question: string, opts?: { readonly masked?: boolean }): Promise<string> {
  const rl = sharedInterface();
  // Pass `question` directly to `rl.question` so readline's initial `\x1b[1G\x1b[0J` refresh redraws
  // the prompt rather than wiping a manually written prompt off the line. `rl.question` renders the
  // prompt synchronously, so enabling `sharedMuted` immediately afterwards keeps the prompt visible
  // while hiding every typed or pasted secret character until Enter.
  sharedMuted = false;
  return await new Promise<string>((resolve) => {
    rl.question(question, (answer) => {
      sharedMuted = false;
      if (opts?.masked) {
        process.stdout.write("\n");
      }
      resolve(answer.trim());
    });
    if (opts?.masked === true) {
      sharedMuted = true;
    }
  });
}

/** Close the shared interactive interface (call in a finally so the process can exit). */
export function closeInteractivePrompt(): void {
  if (sharedRl !== undefined) {
    sharedRl.close();
    sharedRl = undefined;
    sharedMuted = false;
  }
}

/** Open the system browser to a URL (macOS `open`, Linux `xdg-open`, Windows `start`). Best-effort. */
export { defaultOpenBrowser };

/** `omega auth <login|status|logout>`. */
export async function authCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h") || args.length === 0) {
    writeOut(io, authHelp());
    return 0;
  }
  const sub = args[0];
  const rest = args.slice(1);
  const env = io.env ?? process.env;
  const store = io.store ?? new OmegaConnectStore({ env });

  try {
    if (sub === "status") {
      return await authStatus(io, store, env, rest);
    }
    if (sub === "logout") {
      return await authLogout(io, store, rest);
    }
    if (sub === "login") {
      return await authLogin(io, store, env, rest);
    }
    writeErr(io, `Unknown auth subcommand: ${maskEchoedSpan(sub)}\n\n${authHelp()}`);
    return 1;
  } finally {
    // Close the shared interactive interface if any prompt opened it (no-op when tests inject prompts).
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

const LOGIN_VALUE_FLAGS = new Set(["--key"]);
const LOGIN_BOOL_FLAGS = new Set(["--api-key", "--reuse", "--oauth", "--yes", "--pair", "--help", "-h"]);

function unknownLoginFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (LOGIN_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[i + 1] !== undefined) i += 1;
      continue;
    }
    if (LOGIN_BOOL_FLAGS.has(flag) && eq < 0) continue;
    if (flag.startsWith("--") && eq < 0 && vendorForBackend(flag.slice(2)) !== undefined) continue;
    return arg;
  }
  return undefined;
}

/**
 * `omega login` — the smooth, Hermes-style entry point. With no args it offers a one-screen choice
 * (Claude subscription through Claude Code / Anthropic API key from the Console / OpenAI API key) and
 * runs it; with a vendor or method flag it goes straight there. It is a thin front-end over `auth login`
 * so all the gating, redaction, and storage stay in one place.
 *
 *   omega login                         interactive picker
 *   omega login claude | anthropic      → Anthropic Console sign-in in the browser, then paste a key
 *   omega login --reuse                 → the Claude subscription route: check Claude Code is installed
 *   omega login anthropic --api-key     → store an Anthropic API key
 *   omega login openai --api-key        → store an OpenAI API key
 *
 * Omega never signs in to a Claude plan and never presents itself as Claude Code (F-L04-03, decision
 * D1); see `auth-claude-routes.ts`.
 */
export async function loginCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  // W3-06: SSH-safe pairing login. Delegates the whole `--pair` surface to the pairing primitive
  // (no loopback browser, no local port). Kept as a dynamic import so `omega login` stays lean.
  if (hasFlag(args, "--pair")) {
    const { runPairLogin } = await import("./chat/pair-login.js");
    return await runPairLogin(args, {
      stdout: io.stdout,
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.isTty !== undefined ? { isTty: io.isTty } : {})
    });
  }
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(io, loginHelp());
    return 0;
  }

  const badLoginFlag = unknownLoginFlag(args);
  if (badLoginFlag !== undefined) {
    writeErr(io, `Unknown login option: ${maskEchoedSpan(badLoginFlag)}. Run \`omega login --help\` for supported flags.\n`);
    return 2;
  }

  // A token in vendor position that names no vendor is refused HERE, before the method flag can
  // carry it into `auth login` as the default vendor. `omega login invalid-vendor --api-key --key X`
  // used to arrive at `auth login --anthropic --api-key --key X` and overwrite the real credential.
  const vendorArgument = resolveVendorArgument(args);
  if (vendorArgument.kind === "unknown") {
    writeErr(io, unknownVendorMessage(vendorArgument.token, "login", vendorNameFlag(args)));
    return UNKNOWN_VENDOR_EXIT_CODE; // 2, a usage error naming the closest vendors
  }

  // Explicit forms delegate straight to `auth login` (which auto-opens the browser for --oauth).
  const explicitVendor = vendorArgument.kind === "vendor" ? vendorArgument.vendor : undefined;
  const explicitMethod = hasFlag(args, "--api-key")
    ? "--api-key"
    : hasFlag(args, "--reuse")
      ? "--reuse"
      : hasFlag(args, "--oauth")
        ? "--oauth"
        : undefined;
  if (explicitVendor === "anthropic" && explicitMethod === undefined) {
    // `omega login claude`: the Anthropic Console, for a metered API key.
    const env = io.env ?? process.env;
    const store = io.store ?? new OmegaConnectStore({ env });
    try {
      return await anthropicConsoleLogin(io, store, env, valueAfter(args, "--key"), hasFlag(args, "--yes"));
    } finally {
      // The key prompt may have opened the shared readline on a terminal; close it so the CLI exits.
      if (io.prompt === undefined) closeInteractivePrompt();
    }
  }
  if (explicitVendor !== undefined || explicitMethod !== undefined) {
    const vendorFlag = `--${explicitVendor ?? "anthropic"}`;
    // Default method for an explicit vendor with no method = browser OAuth (the subscription path) —
    // EXCEPT OpenAI, whose subscription OAuth is unsupported (its client rejects our loopback redirect
    // and the token targets an undocumented backend), so it defaults to the API-key path. Anthropic
    // (`claude`) never gets here without a method: it goes to the Console above.
    const method = explicitMethod ?? (explicitVendor === "openai" ? "--api-key" : "--oauth");
    const keyValue = valueAfter(args, "--key");
    return await authCommand(
      ["login", vendorFlag, method, ...(keyValue !== undefined ? ["--key", keyValue] : []), ...(hasFlag(args, "--yes") ? ["--yes"] : [])],
      io
    );
  }

  // Interactive picker (the default `omega login`).
  const effectiveIsTty = io.isTty ?? Boolean(process.stdin.isTTY);
  if (io.prompt === undefined && !effectiveIsTty) {
    writeOut(io, loginHelp());
    return 0;
  }
  const prompt = io.prompt ?? readLine;
  try {
    writeOut(io, "Connect a model to Omega:\n");
    writeOut(
      io,
      "  1) Claude subscription — run your own Claude Code (`claude`) as Omega's code worker; Omega never handles your Claude sign-in\n"
    );
    writeOut(io, "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)\n");
    writeOut(io, "  3) OpenAI API key\n");
    const choice = (await prompt("Choose [1/2/3]: ")).trim();
    if (choice === "1") {
      // The Claude subscription is used only through Claude Code itself: no credential is read or
      // stored, so there is no terms question to ask.
      return claudeCodeSubscriptionRoute(claudeRouteContext({ ...io, prompt }, io.env ?? process.env));
    }
    if (choice === "2") {
      const env = io.env ?? process.env;
      const store = io.store ?? new OmegaConnectStore({ env });
      return await anthropicConsoleLogin({ ...io, prompt }, store, env, undefined, false);
    }
    if (choice === "3") {
      return await authCommand(["login", "--openai", "--api-key"], { ...io, prompt });
    }
    if (choice.length > 0) {
      writeErr(io, `Invalid choice "${maskEchoedSpan(choice)}". Expected 1, 2, or 3.\n`);
      return 2;
    }
    writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
    return 0;
  } finally {
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

/** The seams the Claude routes need, from an auth io. A prompt is passed only when someone can answer. */
function claudeRouteContext(io: AuthCommandIo, env: NodeJS.ProcessEnv): ClaudeRouteContext {
  const prompt = io.prompt ?? (io.isTty === true ? readLine : undefined);
  return {
    out: (text) => writeOut(io, text),
    err: (text) => writeErr(io, text),
    env,
    ...(prompt !== undefined ? { prompt } : {}),
    openBrowser: io.openBrowser ?? defaultOpenBrowser,
    ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {})
  };
}

/**
 * `omega login claude`: sign in to the Anthropic Console in the browser and store the pasted key as an
 * Anthropic API key. With `--key` the key is stored straight away and no browser opens. `yes` (`--yes`)
 * answers the question asked before the key replaces a Claude subscription token an earlier version stored.
 */
async function anthropicConsoleLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  key: string | undefined,
  yes: boolean
): Promise<number> {
  const pasted = key ?? (await readAnthropicConsoleKey(claudeRouteContext(io, env)));
  if (pasted === undefined) {
    return 1;
  }
  return await storeApiKey(io, store, env, "anthropic", pasted, yes);
}

/**
 * Vendor if explicitly named as a positional or flag, else undefined (so the picker runs).
 * Delegates to the shared resolver, which skips the VALUES of value-taking flags — a pasted key
 * that happens to spell a vendor alias must never select that vendor.
 */
function vendorMaybe(args: readonly string[]): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "vendor" ? resolved.vendor : undefined;
}

function loginHelp(): string {
  return [
    "omega login [claude|anthropic|openai] [--api-key | --reuse | --oauth] [--key <value>] [--yes]",
    "",
    "The quick way to connect a model. With no arguments it offers a choice:",
    "  1) Claude subscription — run your own Claude Code (`claude`) as Omega's code worker",
    "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)",
    "  3) OpenAI API key",
    "",
    "  omega login --api-key <key> [--gateway-url <url>]  sign in to Future AGI AI Gateway (stores in ~/.omega/auth.json)",
    "  omega login claude        open the Anthropic Console's API-keys page, then paste the key (hidden prompt);",
    "                            a key that would replace a Claude subscription token an earlier version stored",
    "                            asks first (type y), or --yes",
    "  omega login --reuse       Claude subscription: check that Claude Code is installed and show the code-worker",
    "                            route that runs it (`omega code-worker chat --provider claude-code`); reads no",
    "                            Claude credential and stores nothing. --oauth for Anthropic is the Console sign-in.",
    "  omega login openai --api-key [--key <value>]   store an OpenAI API key (else a hidden paste prompt)",
    "  omega login --pair        pair a headless box (SSH/CI): approve from another Omega install that shares this $OMEGA_HOME",
    "",
    "More model vendors (API key — `omega login <vendor> --api-key`, then `omega chat --backend <vendor>`):",
    `  ${vendorListText()}\n${localServerLine()}`,
    "",
    "Secrets are stored 0600 in ~/.omega/connect.json and never printed. `omega auth status` shows state.",
    ""
  ].join("\n");
}

async function authStatus(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[] = []
): Promise<number> {
  const json = rest.includes("--json");
  const badFlag = rest.find((arg) => arg !== "--json" && arg !== "--help" && arg !== "-h");
  if (badFlag !== undefined) {
    const msg = `Unknown auth status option: ${maskEchoedSpan(badFlag)}. Supported flags: --json, --help.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  if (json) {
    const { inspectFastAuthStatus } = await import("./startup-fast-path.js");
    const report = inspectFastAuthStatus(env);
    writeOut(io, `${JSON.stringify(report, null, 2)}\n`);
    return report.storeError !== undefined ? 1 : 0;
  }
  let config: Awaited<ReturnType<OmegaConnectStore["load"]>>;
  try {
    config = await store.load();
  } catch (error) {
    const detail = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
    writeErr(io, `omega auth · store: ${store.file}\n  ⚠ WARNING: unreadable credential store (${detail}) — stored credentials could not be loaded.\n  Fix: repair or remove ${store.file}, then re-run \`omega login\`.\n`);
    return 1;
  }
  writeOut(io, `omega auth · store: ${store.file}\n`);
  writeOut(io, `ToS acknowledged for subscription/OAuth paths: ${config.tosAcknowledged ? "yes" : "no"}\n\n`);
  const oneKeyEnv =
    !env["AGENTCC_BASE_URL"]?.trim() && env["OMEGA_GATEWAY_URL"]?.trim()
      ? { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(env["OMEGA_GATEWAY_URL"]) }
      : env;
  const oneKey = resolveOneKeyGateway(oneKeyEnv);
  if (oneKey.configured && oneKey.baseUrl !== undefined) {
    writeOut(io, `  future-agi gateway: apiKey (env AGENTCC_API_KEY -> ${oneKey.baseUrl}) — one-key routing active\n`);
  }
  for (const vendor of VENDORS) {
    const cred = config.credentials[vendor];
    if (cred !== undefined) {
      // A Claude subscription token an earlier version stored is skipped by every route.
      const impersonation = vendor === "anthropic" && cred.authMode === "oauth" ? UNUSED_CLAUDE_TOKEN_STATUS : "";
      let expiry = "";
      if (typeof cred.expiresAt === "number" && Number.isFinite(cred.expiresAt)) {
        const d = new Date(cred.expiresAt);
        if (!Number.isNaN(d.getTime())) {
          expiry = ` · expires ${d.toISOString()}`;
        }
      }
      writeOut(
        io,
        `  ${vendor}: ${cred.authMode} (${cred.source ?? "manual"}) ${cred.secret.preview()}${expiry}${impersonation}\n`
      );
    } else {
      const envFallback = vendorEnvApiKey(vendor, env);
      if (envFallback !== undefined) {
        writeOut(io, `  ${vendor}: apiKey (env ${envFallback.envVar}) — not stored; available as a fallback\n`);
      } else {
        writeOut(io, `  ${vendor}: not configured\n`);
      }
    }
  }
  writeOut(io, claudeCodeStatusLine({ env, ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}) }));
  return 0;
}

async function authLogout(io: AuthCommandIo, store: OmegaConnectStore, rest: readonly string[]): Promise<number> {
  if (rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token="))) {
    // Only the quarantined Claude subscription token, after a typed y or --yes.
    return removeUnusedClaudeToken(claudeTokenContext(io), store, rest);
  }
  const vendor = vendorFromArgs(rest);
  if (vendor === undefined) {
    writeErr(io, unknownVendorMessage(unknownVendorToken(rest) ?? "", "auth logout", vendorNameFlag(rest)));
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const stored = (await store.load()).credentials[vendor];
  if (stored === undefined) {
    // Nothing to remove: say so rather than report a removal that did not happen. (An env-var key
    // such as OPENAI_API_KEY is not stored here, so logout never affects it.)
    writeOut(io, `No ${vendor} credential stored; nothing removed.\n`);
    return 0;
  }
  if (isUnusedClaudeToken(vendor, stored.authMode)) {
    // The quarantined Claude subscription token: asked first, exactly as `--claude-token` asks.
    return confirmRemoveUnusedClaudeToken(claudeTokenContext(io), store, stored, rest.includes("--yes"));
  }
  await store.clearCredential(vendor);
  writeOut(io, `Removed ${vendor} credential from ${store.file}.\n`);
  return 0;
}

async function authLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[]
): Promise<number> {
  // Vendor validation is the FIRST thing this function does: an unknown vendor must not reach the
  // key prompt, the ToS gate, or `store.setCredential`. Falling back to the default here is how a
  // mistyped provider silently overwrote a real credential (OMEGA-QA-033).
  const vendor = vendorFromArgs(rest);
  if (vendor === undefined) {
    writeOut(io, unknownVendorMessage(unknownVendorToken(rest) ?? "", "login", vendorNameFlag(rest)));
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const prompt = io.prompt ?? readLine;

  // --- Claude: no Claude plan sign-in, no Claude Code identity. ---
  // `--reuse` is the Claude subscription route (Claude Code itself); `--oauth` is the Console sign-in.
  if (vendor === "anthropic" && hasFlag(rest, "--reuse")) {
    return claudeCodeSubscriptionRoute(claudeRouteContext(io, env));
  }
  if (vendor === "anthropic" && hasFlag(rest, "--oauth")) {
    writeOut(io, "For Anthropic, --oauth signs you in to the Anthropic Console for an API key; Omega does not sign in to Claude plans.\n");
    return await anthropicConsoleLogin(io, store, env, valueAfter(rest, "--key"), hasFlag(rest, "--yes"));
  }

  // --- Subscription paths (OAuth login / stored-cred reuse): opt-in, ToS-acknowledged, never default. ---
  // The ToS gate lives INSIDE `oauthLogin` / `reuseForeignCredential`, so every entry point (this CLI
  // path, the `omega login` picker, and the programmatic `loginViaOAuth`) is gated identically.
  if (hasFlag(rest, "--oauth") || hasFlag(rest, "--reuse")) {
    return hasFlag(rest, "--reuse")
      ? await reuseForeignCredential(io, store, env, vendor)
      : await oauthLogin(io, store, vendor);
  }

  // Accept a key inline (--key <v>), else prompt for a masked paste.
  let key = valueAfter(rest, "--key");
  if (key === undefined) {
    if (io.prompt === undefined && io.isTty === false) {
      writeErr(io, `No API key provided. Pass --key <value> or run interactively.\n`);
      return 1;
    }
    key = await prompt(`Paste your ${vendor} API key (input hidden): `, { masked: true });
  }
  return await storeApiKey(io, store, env, vendor, key, hasFlag(rest, "--yes"));
}

/**
 * Store a pasted or given API key for a vendor and confirm the backend builds (no network call). An anthropic
 * key that would replace a Claude subscription token an earlier version stored says so and asks first; `yes`
 * (`--yes`) answers for the caller ({@link replaceUnusedClaudeTokenWithApiKey}).
 */
async function storeApiKey(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  rawKey: string,
  yes: boolean
): Promise<number> {
  const key = rawKey.trim();
  if (key.length === 0) {
    writeErr(io, "No key entered; nothing stored.\n");
    return 1;
  }

  const credential: ConnectCredential = {
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(key, `${vendor}-apiKey`),
    source: "manual"
  };
  const overToken = await replaceUnusedClaudeTokenWithApiKey(claudeTokenContext(io), store, credential, yes);
  if (overToken === 1) {
    return 1;
  }
  if (overToken === "none") {
    await store.setCredential(credential);
  }
  writeOut(
    io,
    `Stored ${vendor} API key (${credential.secret.preview()}) in ${store.file}` +
      `${overToken === "replaced" ? "; it replaced the Claude subscription token" : ""}.\n`
  );

  // Validation: build the backend to confirm it resolves (construction only — no network call).
  const resolved = await resolveConnectBackend({ vendor, store, env });
  persistDefaultUserChatBackend(
    store.dir,
    vendor,
    resolved.ok ? resolved.model : defaultModelForVendor(vendor, "apiKey")
  );
  writeOut(io, resolved.ok ? `Backend ready: ${vendor} (${resolved.model}).\n` : `Note: ${resolved.reason}\n`);
  return 0;
}

/**
 * The subscription terms notice, as one unwrapped paragraph. The CLI prints it wrapped to the terminal
 * ({@link formatSubscriptionTermsNotice}); the chat TUI shows it on its terms card, where the card wraps it.
 */
export const SUBSCRIPTION_TERMS_NOTICE =
  "ChatGPT-subscription login reuses your ChatGPT plan from a third-party tool, which is outside the " +
  "vendor's supported use (a Terms gray area). It can be rate-limited or refused by the vendor. The " +
  "API-key path has no such risk.";

/**
 * The notice as the CLI prints it: a blank line, `  ⚠ ` and the notice, continuation lines indented four
 * spaces. Given `columns`, every line fits in `columns - 1` cells (words are never split; a word longer
 * than a line stands alone), so no terminal wraps it again and the indent holds. Without `columns` it is
 * one line. Widths below 20 are treated as 20.
 */
export function formatSubscriptionTermsNotice(columns?: number): string {
  const first = "  ⚠ ";
  const rest = "    ";
  if (columns === undefined || !Number.isFinite(columns)) {
    return `\n${first}${SUBSCRIPTION_TERMS_NOTICE}\n`;
  }
  const limit = Math.max(20, Math.floor(columns)) - 1;
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of SUBSCRIPTION_TERMS_NOTICE.split(" ")) {
    if (!empty && line.length + 1 + word.length > limit) {
      lines.push(line);
      line = rest + word;
    } else {
      line = empty ? line + word : `${line} ${word}`;
    }
    empty = false;
  }
  lines.push(line);
  return `\n${lines.join("\n")}\n`;
}

/** The width the terms notice is wrapped to: `io.columns`, else `stdout`'s width when it is a terminal. */
function termsNoticeColumns(io: AuthCommandIo): number | undefined {
  if (io.columns !== undefined) {
    return io.columns;
  }
  const out = io.stdout as { readonly isTTY?: boolean; readonly columns?: number };
  return out.isTTY === true && typeof out.columns === "number" && out.columns > 0 ? out.columns : undefined;
}

/**
 * The ToS gate for every subscription path (OAuth login / reuse). Returns true only when the user
 * has acknowledged the gray-area notice — already stored, or accepted interactively now. Absent an
 * acknowledgment and a way to ask, it refuses (fail-closed) and points at the API-key path.
 *
 * "A way to ask" means an injected `io.prompt`, or `io.isTty === true` (the CLI then reads the
 * terminal). An io that states neither — a programmatic caller with only `{ stdout }` — is treated as
 * non-interactive: it is refused rather than having a readline opened on its stdin. The chat TUI passes
 * a prompt that shows its terms card, so the refusal is never shown inside the TUI.
 *
 * The question handed to the prompt starts with the notice (so the CLI's own reader prints both), and
 * `opts.notice` carries the notice unwrapped for a surface that draws it itself.
 */
async function ensureTosAcknowledged(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>
): Promise<boolean> {
  const config = await store.load();
  if (config.tosAcknowledged) {
    return true;
  }
  const notice = formatSubscriptionTermsNotice(termsNoticeColumns(io));
  if (io.prompt === undefined && io.isTty !== true) {
    writeOut(io, notice);
    writeErr(io, "    Refusing without acknowledgment. Re-run interactively, or use `--api-key`.\n");
    return false;
  }
  const answer = (await prompt(`${notice}    Type 'yes' to acknowledge and continue: `, { notice: SUBSCRIPTION_TERMS_NOTICE }))
    .trim()
    .toLowerCase();
  if (answer !== "yes" && answer !== "y") {
    writeOut(io, "    Not acknowledged; nothing changed.\n");
    return false;
  }
  await store.acknowledgeTos(new Date().toISOString());
  return true;
}

/**
 * Run the browser OAuth login for a vendor and persist the credential — the in-TUI / programmatic entry point
 * (the chat model-picker "Log in" → "browser" path calls this). Returns 0 on success. Opens the system browser
 * by default; tests inject `io.openBrowser` + `io.autoCallback` to drive it offline.
 *
 * Gated exactly like `omega auth login --oauth`: unless the store already records the ToS acknowledgment,
 * the caller must supply `io.prompt` (or `io.isTty: true`) so the user can acknowledge it. Otherwise this
 * returns 1 after writing the refusal to `io.stdout`, and nothing is stored and no browser is opened. The
 * chat TUI supplies a prompt that shows its terms card (`createTuiOAuthLoginIo` in
 * `chat/tui/oauth-login-relay.ts`), so a TUI user is asked on screen and never sees that refusal.
 */
export async function loginViaOAuth(store: OmegaConnectStore, vendor: ConnectVendor, io: AuthCommandIo): Promise<number> {
  return oauthLogin(io, store, vendor);
}

/** Run the PKCE loopback OAuth login for a vendor (ToS-gated) and store the resulting tokens. */
async function oauthLogin(io: AuthCommandIo, store: OmegaConnectStore, vendor: ConnectVendor): Promise<number> {
  if (vendor === "anthropic") {
    // No Claude plan sign-in exists in Omega: refuse before the terms gate and the browser.
    writeErr(io, NO_CLAUDE_BROWSER_LOGIN);
    return 1;
  }
  if (!(await ensureTosAcknowledged(io, store, io.prompt ?? readLine))) {
    return 1;
  }
  const provider = CONNECT_OAUTH_PROVIDERS[vendor];
  if (provider === undefined) {
    // An OpenAI-compatible vendor (Gemini/Groq/OpenRouter/…) has no subscription OAuth — API key only.
    writeErr(io, `${maskEchoedSpan(vendor)} authenticates with an API key (no subscription login). Run \`omega login ${maskEchoedSpan(vendor)} --api-key\`.\n`);
    return 1;
  }
  if (vendor === "openai") {
    // EXPERIMENTAL ChatGPT-subscription path (Codex/Hermes parity): the callback is pinned, so login
    // can complete; the token then drives OpenAI's private chatgpt.com/backend-api (the standard API
    // rejects subscription tokens). Undocumented + ToS-gray + OpenAI may region-gate the client.
    writeOut(io, "Note: ChatGPT-subscription login is EXPERIMENTAL — it drives OpenAI's private backend (undocumented); may be refused/region-gated. An OpenAI API key is the supported path.\n");
  } else if (provider.bestEffort) {
    writeOut(io, `Note: ${vendor} OAuth login is best-effort and may be region/client-gated.\n`);
  }
  try {
    // Auto-open the system browser by default (the smooth path); tests inject io.openBrowser.
    const openBrowser = io.openBrowser ?? defaultOpenBrowser;
    const result = await runOAuthLogin({
      provider,
      log: (line) => writeOut(io, line),
      openBrowser,
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.autoCallback !== undefined ? { autoCallback: io.autoCallback } : {})
    });
    const credential: ConnectCredential = {
      vendor,
      authMode: "oauth",
      secret: result.accessToken,
      ...(result.refreshToken !== undefined ? { refreshToken: result.refreshToken } : {}),
      ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
      source: "login",
      // The ChatGPT backend requires the account id (from the token's JWT) as a request header.
      ...(result.accountId !== undefined ? { meta: { chatgptAccountId: result.accountId } } : {})
    };
    await store.setCredential(credential);
    persistDefaultUserChatBackend(store.dir, vendor, defaultModelForVendor(vendor, "oauth"));
    writeOut(io, `Stored ${vendor} OAuth token (${credential.secret.preview()}).\n`);
    return 0;
  } catch (error) {
    // vendor is narrowed to a subscription-OAuth-capable vendor here (OpenAI returned above).
    const status = error instanceof OAuthError ? error.status : undefined;
    const hint =
      status === 403
        ? " — subscription login appears unavailable for this client/region; use `--api-key` instead."
        : "";
    writeErr(io, `OAuth login failed: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}${maskCaughtErrorText(error, hint)}\n`);
    return 1;
  }
}

/**
 * Import an existing CLI's stored credential, read-only, into Omega's own store. ToS-gated: the
 * foreign store (Keychain item / credentials file) is not even read until the gate passes.
 */
async function reuseForeignCredential(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  _env: NodeJS.ProcessEnv,
  vendor: ConnectVendor
): Promise<number> {
  if (!(await ensureTosAcknowledged(io, store, io.prompt ?? readLine))) {
    return 1;
  }
  // Anthropic never reaches here: its `--reuse` is the Claude Code route.
  const reader = io.readCodex ?? readCodexCredential;
  const result = await reader({});
  if (!result.ok || result.credential === undefined) {
    writeErr(io, `Could not reuse ${maskEchoedSpan(vendor)} credentials: ${maskEchoedValue(result.reason ?? "unknown reason")}\n`);
    return 1;
  }
  // Copy into Omega's OWN store; the foreign store was read-only and is never written/refreshed.
  await store.setCredential(result.credential);
  persistDefaultUserChatBackend(store.dir, vendor, defaultModelForVendor(vendor, result.credential.authMode));
  writeOut(
    io,
    `Imported ${vendor} ${result.credential.authMode} credential from ${result.origin ?? "the local CLI"} ` +
      `(${result.credential.secret.preview()}; read-only, the source was not modified).\n`
  );
  return 0;
}

function authHelp(): string {
  return [
    "omega auth <login|status|logout> [--anthropic|--openai] [--api-key] [--key <value>]",
    "",
    "  login   --anthropic|--openai --api-key   store a vendor API key (Mode C, the sanctioned default)",
    "          --key <value>                    provide the key inline (else a hidden paste prompt)",
    "          --yes                            --anthropic: replace a Claude subscription token an earlier version",
    "                                           stored without asking (else the command asks first: type y)",
    "          --oauth                          --openai: ChatGPT-subscription OAuth login (opt-in, ToS-acknowledged);",
    "                                           --anthropic: sign in to the Anthropic Console for an API key",
    "          --reuse                          --openai: import the local Codex login, READ-ONLY;",
    "                                           --anthropic: the Claude subscription route through Claude Code",
    "                                           (reads no Claude credential, stores nothing)",
    "  status                                   show configured backends; stored credential previews show at most the final four characters (values shorter than eight show no tail)",
    "  logout  [--anthropic|--openai] [--yes]   remove a stored credential; a Claude subscription token an earlier",
    "                                           version stored only after asking (type y), or with --yes",
    "  logout  --claude-token [--yes]           remove only a Claude subscription token an earlier version stored;",
    "                                           asks first (type y), or --yes",
    "",
    "Credentials are stored in ~/.omega/connect.json (0600). Secrets are never printed.",
    "Run `omega setup` for the guided first-run wizard.",
    ""
  ].join("\n");
}

/** The Anthropic Console's API-keys page, for the chat TUI's Console choice. */
export { ANTHROPIC_CONSOLE_API_KEYS_URL } from "./auth-claude-routes.js";

/**
 * The seams the Claude subscription token's questions need (removing it, or replacing it with an API key): a
 * prompt only when someone can answer, a terminal or a test's scripted answers.
 */
function claudeTokenContext(io: AuthCommandIo): Pick<ClaudeRouteContext, "out" | "err" | "prompt"> {
  const prompt = io.prompt ?? (io.isTty === true ? readLine : undefined);
  return { out: (text) => writeOut(io, text), err: (text) => writeErr(io, text), ...(prompt !== undefined ? { prompt } : {}) };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
