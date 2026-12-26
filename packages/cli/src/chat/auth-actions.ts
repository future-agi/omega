/**
 * In-TUI auth actions (Phase AUTH) — make authentication actually WORK from inside chat/onboarding, not just
 * print CLI guidance. Two non-browser paths a TUI can drive cleanly:
 *   - REUSE: read an existing Codex, Claude Code, or GitHub Copilot editor login (read-only) and persist it to the Connect store.
 *   - API KEY: persist a pasted key for a vendor.
 * Both write through {@link ConnectStore} (connect.json), which `detectProviders` reads — so after either, the
 * vendor shows `configured · via:connect` in the model picker. (Live same-session provider rebind is the
 * separate `/model` path; storing the credential is the auth itself.)
 *
 * Logic lives here (deps injected) so it is unit-testable without touching the real Keychain/disk; the live
 * controller wires the real ConnectStore + foreign readers.
 */
import type { ConnectCredential, ConnectVendor } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { VENDOR_PROFILES, vendorEnvApiKey } from "../connect/backend.js";
import { API_KEY_VENDORS as CONNECT_API_KEY_VENDORS } from "../connect/vendor-argument.js";
import { readClaudeCodeCredential, readCodexCredential, readCopilotAppsCredential, type ForeignCredentialResult } from "../connect/foreign-readers.js";
import { CLAUDE_CODE_ROUTE_COMMAND } from "../auth-claude-routes.js";
import type { LocalAgentScanEntry } from "../import/types.js";
import { reusableLoginLabel, type ReusableLoginVendor } from "./reusable-login.js";
import { AUTH_MENU_REUSABLE_LOGINS } from "./tui/auth-menu-offers.js";

/**
 * Vendors that accept a pasted API key here: every Connect vendor except the keyless local servers (Ollama,
 * LM Studio), in `VENDOR_PROFILES` order (connect/vendor-argument.ts). It used to be a hand-written list of 8,
 * so 23 of the providers `/model` lists could not be given a key in the TUI (audit FR-03).
 */
export const API_KEY_VENDORS: readonly ConnectVendor[] = CONNECT_API_KEY_VENDORS;

/** One row of the API-key field's vendor list: the vendor id and its `VENDOR_PROFILES` label. */
export interface ApiKeyVendorChoice {
  readonly id: ConnectVendor;
  readonly label: string;
}

/** {@link API_KEY_VENDORS} with their labels, for the TUI's API-key field. */
export const API_KEY_VENDOR_CHOICES: readonly ApiKeyVendorChoice[] = API_KEY_VENDORS.map((id) => ({
  id,
  label: VENDOR_PROFILES[id].label
}));

/** True when `vendor` takes a pasted API key ({@link API_KEY_VENDORS}). */
export function isApiKeyVendor(vendor: string): vendor is ConnectVendor {
  return (API_KEY_VENDORS as readonly string[]).includes(vendor);
}

/** The parts of a `/model` row that decide whether picking it needs a key first. */
export interface ModelPickCredentialState {
  readonly vendor: string;
  readonly configured: boolean;
  readonly via?: "env" | "connect" | "local" | "none";
  readonly credential?: "service-account" | "local-cli";
}

/**
 * True when picking this `/model` row should open the API-key field for its vendor first (audit FR-03): the
 * row is not configured, and its vendor takes a pasted key. A local server (`via: "local"`) needs no key, the
 * house Vertex model needs a service-account key file, Claude Code uses the local `claude` CLI, and a provider
 * from providers.json names its own key variable; none of those is asked for a key here.
 */
export function modelPickNeedsApiKey(option: ModelPickCredentialState | undefined): boolean {
  return option !== undefined
    && !option.configured
    && option.via !== "local"
    && option.credential !== "service-account"
    && option.credential !== "local-cli"
    && isApiKeyVendor(option.vendor);
}

export interface AuthActionDeps {
  /** Persist a credential (real: ConnectStore.setCredential). */
  readonly setCredential: (credential: ConnectCredential) => Promise<unknown>;
  /** Read an existing Codex login (read-only). Defaults to the real reader. */
  readonly readCodex?: () => Promise<ForeignCredentialResult>;
  /** Read an existing Claude Code login (read-only). Defaults to the real reader. */
  readonly readClaudeCode?: () => Promise<ForeignCredentialResult>;
  /** Read an existing GitHub Copilot editor login (read-only). Defaults to the real reader. */
  readonly readCopilot?: () => Promise<ForeignCredentialResult>;
}

export interface AuthActionResult {
  readonly ok: boolean;
  readonly vendor?: string;
  readonly reason?: string;
}

/**
 * What `/import agents` says about a login it found for another agent CLI. Each line is exact against
 * the full-screen menu offers, through its shared rule:
 *   - Codex: while hidden from the menu, its login can be imported through the unchanged shell route.
 *   - Claude Code: its existing login can be reused read-only through `/login`.
 *   - GitHub Copilot: its editor login can be reused from the local apps.json file.
 *   - Gemini CLI: its Google login is not imported. Omega's Gemini chat reads `GEMINI_API_KEY` (Connect's
 *     `google` profile), or a Google key stored with `/login` → "Paste an API key"; the line says which
 *     applies. It names variables only, never a value.
 */
export function foundLoginHint(agentId: string, env: Readonly<Record<string, string | undefined>> = {}): string {
  if (agentId === "codex") return AUTH_MENU_REUSABLE_LOGINS.includes("codex")
    ? "login available (reuse via /login)"
    : "login found (omega auth login --openai --reuse imports it)";
  if (agentId === "claude-code") {
    return `Claude subscription: existing Claude Code login can be reused read-only via /login (or runs through ${CLAUDE_CODE_ROUTE_COMMAND})`;
  }
  if (agentId === "gemini-cli") {
    if ((env.GEMINI_API_KEY ?? "").trim() !== "") {
      return "GEMINI_API_KEY is set: Omega's Gemini chat (omega chat --backend google) reads it as it is; nothing to import";
    }
    const setIt = "set GEMINI_API_KEY, or add a Google key with /login → Paste an API key";
    return (env.GOOGLE_API_KEY ?? "").trim() !== ""
      ? "GOOGLE_API_KEY is set: Omega's Gemini chat (omega chat --backend google) uses it while GEMINI_API_KEY is not set and no Google key is saved"
      : `its Google login is not imported: ${setIt}`;
  }
  return "its login is not imported";
}

/**
 * The text of `/import agents` (scan): one line per installed agent CLI with what can be imported, then
 * how to import it. Every login line comes from {@link foundLoginHint}.
 */
export function importAgentsScanText(
  installed: readonly LocalAgentScanEntry[],
  env: Readonly<Record<string, string | undefined>>
): string {
  if (installed.length === 0) {
    return "No other agent CLIs detected on this machine (looked for Claude Code, Claude Desktop, Codex, Gemini, Cursor, VS Code, Windsurf, OpenCode). Nothing to import.";
  }
  const lines = installed.map((agent) => {
    const imp = agent.importable;
    const bits: string[] = [];
    if (imp.credentials === "present") bits.push(foundLoginHint(agent.id, env));
    if (imp.mcpServers > 0) {
      bits.push(`${imp.mcpServers} MCP server${imp.mcpServers === 1 ? "" : "s"}${imp.mcpServerNames.length > 0 ? ` (${imp.mcpServerNames.join(", ")})` : ""}`);
    }
    if (imp.instructions.length > 0) bits.push(`${imp.instructions.length} instruction file${imp.instructions.length === 1 ? "" : "s"}`);
    if (imp.subagents > 0) bits.push(`${imp.subagents} subagent${imp.subagents === 1 ? "" : "s"}`);
    if (imp.modelPref !== undefined) bits.push(`model: ${imp.modelPref}`);
    const found = bits.length > 0 ? bits.join(" · ") : agent.warnings.length > 0 ? "settings not readable" : "nothing importable";
    return [`  • ${agent.displayName} — ${found}`, ...agent.warnings.map((warning) => `    ⚠ ${warning}`)].join("\n");
  });
  const names = AUTH_MENU_REUSABLE_LOGINS.map(reusableLoginLabel);
  const loginTrailer = names.length > 0
    ? `A ${names.join(" / ")} login is reused via /login; pick a model via /model.`
    : "Pick a model via /model.";
  return `Found ${installed.length} agent${installed.length === 1 ? "" : "s"} you already use:\n${lines.join("\n")}\n\n` +
    "`/import agents apply` brings in the MCP servers, with the keys they use, and the instructions. " + loginTrailer;
}

/**
 * Reuse an existing CLI login: Claude Code or Codex, in menu order. On a hit, persist it and report the vendor.
 * Foreign stores are read-only and never refreshed or modified. Never throws — a read/store failure returns
 * `{ ok:false, reason }`.
 */
export async function reuseExistingLogin(
  deps: AuthActionDeps,
  vendors?: readonly ReusableLoginVendor[]
): Promise<AuthActionResult> {
  const candidates: readonly { readonly vendor: ReusableLoginVendor; readonly read: () => Promise<ForeignCredentialResult> }[] = [
    { vendor: "codex", read: deps.readCodex ?? readCodexCredential },
    { vendor: "claude-code", read: deps.readClaudeCode ?? readClaudeCodeCredential },
    { vendor: "github-copilot", read: deps.readCopilot ?? readCopilotAppsCredential }
  ];
  const offered = candidates.filter((candidate) => vendors === undefined || vendors.includes(candidate.vendor));
  if (offered.length === 0) {
    return { ok: false, reason: "no reusable saved login is offered by this menu" };
  }
  const reasons: string[] = [];
  try {
    for (const candidate of offered) {
      const result = await candidate.read();
      if (result.ok && result.credential !== undefined) {
        await deps.setCredential(asNewSignIn(result.credential));
        return { ok: true, vendor: result.credential.vendor };
      }
      if (result.reason !== undefined) reasons.push(result.reason);
    }
    return { ok: false, reason: reasons.join(" ") || "no reusable login found" };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Persist a pasted API key for a vendor as an `apiKey` credential. Never throws. An anthropic key is not stored
 * while the anthropic entry holds a Claude subscription token an earlier version stored: the chat cannot ask
 * before the key replaces it, so the result's `notice` says so and names the commands that ask.
 */
export async function storeProviderApiKey(
  deps: Pick<AuthActionDeps, "setCredential"> & StoredCredentialReader,
  vendor: string,
  key: string
): Promise<ApiKeyStoreResult> {
  const v = vendor.trim().toLowerCase();
  if (!isApiKeyVendor(v)) {
    return { ok: false, reason: `unknown vendor "${vendor}" (choose: ${API_KEY_VENDORS.join(", ")})` };
  }
  const secret = key.trim();
  if (secret.length === 0) {
    return { ok: false, reason: "no key provided" };
  }
  try {
    await deps.setCredential({
      vendor: v as ConnectVendor,
      authMode: "apiKey",
      secret: new RedactedSecret(secret, `${v}-apiKey`),
      source: "manual"
    });
    return { ok: true, vendor: v };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Reads the credential the store holds for a vendor (real: `(await ConnectStore.load()).credentials[vendor]`). */
export interface StoredCredentialReader {
  readonly storedCredential: (vendor: ConnectVendor) => Promise<ConnectCredential | undefined>;
}

/** {@link storeProviderApiKey}'s result: `notice`, when present, is shown to the user as it is. */
export interface ApiKeyStoreResult extends AuthActionResult {
  readonly notice?: string;
  /** The vendor refused the key: the chat asks for it again instead of going back to the menu. */
  readonly keyRefused?: true;
}

/**
 * The note `/import <tool> keys` shows: the vendors imported (names only, never a value), then each notice of a
 * key that was not stored ({@link storeProviderApiKey}).
 */
export function importedProviderKeysNote(tool: string, imported: readonly string[], notices: readonly string[]): string {
  const head = imported.length > 0 ? `imported ${imported.join(", ")} from ${tool} (values not shown)` : "nothing imported";
  return [head, ...notices].join(". ");
}

/** Key prefixes that belong to one vendor. A bare `sk-` is left out: OpenAI, DeepSeek, Moonshot and others share it. */
const API_KEY_PREFIXES: readonly (readonly [prefix: RegExp, vendor: ConnectVendor])[] = [
  [/^sk-ant-/u, "anthropic"],
  [/^sk-or-/u, "openrouter"],
  [/^sk-(?:proj|svcacct|admin)-/u, "openai"],
  [/^(?:AIza|AQ\.)/u, "google"], // `AQ.`: every key that Google AI Studio has made since 28 May 2026
  [/^gsk_/u, "groq"],
  [/^xai-/u, "xai"],
  [/^nvapi-/u, "nvidia"],
  [/^hf_/u, "huggingface"],
  [/^pplx-/u, "perplexity"],
  [/^csk-/u, "cerebras"]
];

/** The vendor whose key prefix `key` starts with, or `undefined` when the prefix does not say. */
export function vendorOfApiKey(key: string): ConnectVendor | undefined {
  return API_KEY_PREFIXES.find(([prefix]) => prefix.test(key))?.[1];
}

/** Why `key` can not be a whole key of `vendor`, with what to do; `undefined` when nothing speaks against it. */
export function incompleteApiKeyNotice(vendor: string, key: string): string | undefined {
  const v = vendor.trim().toLowerCase();
  const reason = isApiKeyVendor(v) && key.length > 0 ? incompleteApiKeyReason(v, key) : undefined;
  return reason === undefined ? undefined : `${reason} Nothing was saved.`;
}

/**
 * Asks the vendor whether it accepts `key` before the chat saves it, with the same request as `omega login`. Returns
 * the line to show when the vendor refuses the key; `undefined` when it accepts it or the check could not decide
 * (no network, no address to check at), in which case the key is saved as `omega login` saves it.
 */
export async function apiKeyRefusalNotice(
  vendor: string,
  key: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly fetch?: typeof fetch } = {}
): Promise<string | undefined> {
  const v = vendor.trim().toLowerCase();
  if (!isApiKeyVendor(v) || key.trim().length === 0) return undefined;
  const checked = await verifyVendorApiKey(v, key, options).catch(() => undefined);
  if (checked?.status !== "rejected") return undefined;
  const why = checked.reason === undefined ? `HTTP ${checked.httpStatus}` : `HTTP ${checked.httpStatus}: ${checked.reason}`;
  return `${VENDOR_PROFILES[v].label} did not accept this key (${why}). Nothing was saved. Copy the whole key and paste it again.`;
}

/**
 * Why a key just saved for `vendor` is not the one in use: a variable or a `<vendor>.key` file is read before it
 * (the order of `resolveConnectBackend`). `undefined` when neither exists or it holds the same key.
 */
export async function savedKeyNotInUseLine(vendor: string, key: string, env: NodeJS.ProcessEnv, storeDir: string): Promise<string | undefined> {
  const v = vendor.trim().toLowerCase();
  if (!isApiKeyVendor(v)) return undefined;
  const line = (where: string, what: string): string => `${where} is used first. To use the new key, remove that ${what} and start omega again.`;
  const fromEnv = vendorEnvApiKey(v, env);
  if (fromEnv !== undefined && fromEnv.shared !== true) return fromEnv.value === key.trim() ? undefined : line(`${fromEnv.envVar} in the environment`, "variable");
  for (const name of providerKeyFileNames(v, VENDOR_PROFILES[v].aliases ?? [])) {
    const fromFile = await readProviderKeyFile(storeDir, name.slice(0, -".key".length));
    if (fromFile !== undefined) return fromFile === key.trim() ? undefined : line(`The key in ${path.join(storeDir, name)}`, "file");
  }
  return undefined;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import path from "node:path";
import { providerKeyFileNames, readProviderKeyFile } from "../connect/key-file.js";
import { verifyVendorApiKey } from "../providers/live-key-check.js";
import { incompleteApiKeyReason } from "../auth/pasted-api-key.js";
import { asNewSignIn } from "../connect/shared-renewal.js";

/** The models that the company names for this key, or undefined when it does not tell them in time. A key that was just saved is asked for once. */
export async function modelsOfKey(vendor: string, key: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<readonly string[] | undefined> {
  const v = vendor.trim().toLowerCase();
  // Under a test runner only a service that the test itself brings is asked.
  if (!isApiKeyVendor(v) || (fetchImpl === fetch && env.VITEST !== undefined)) return undefined;
  const { modelsForKey } = await import("../connect/model-list-refresh.js");
  const listed = await modelsForKey({ vendor: v, baseUrl: VENDOR_PROFILES[v].baseUrl ?? "", key }, env, fetchImpl).catch(() => undefined);
  return listed !== undefined && listed.length > 0 ? listed : undefined;
}

/** The same for an account that somebody just signed in to: only GitHub Copilot tells such a sign-in its models. */
export async function modelsOfSignIn(credential: ConnectCredential | undefined, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<readonly string[] | undefined> {
  if (credential?.vendor !== "github-copilot" || (fetchImpl === fetch && env.VITEST !== undefined)) return undefined;
  return await (await import("../connect/copilot-models.js")).copilotModels(credential, env, fetchImpl);
}
