import { goneProviderAtSignIn } from "../gone-provider-names.js"; import { closestProviderNames, providerNameNotShown, shownProviderName, UNKNOWN_PROVIDER_EXIT_CODE } from "../provider-name-refusal.js";
import { configuredOAuthProviderIds } from "./providers.js";
import { CONNECT_VENDORS, NATIVE_CONNECT_VENDORS, VENDOR_PROFILES, vendorForBackend } from "./vendor-metadata.js";
import type { ConnectVendor } from "./store.js";

/** The exit code of a refused vendor name: a usage error; it exited 1 before. */
export const UNKNOWN_VENDOR_EXIT_CODE = UNKNOWN_PROVIDER_EXIT_CODE;

/**
 * Resolving "which vendor did the operator name?" for the credential commands.
 *
 * This is its own module because the answer gates a WRITE to the credential store, and the old
 * inline resolver could only say "anthropic" or "anthropic": it scanned every token for something
 * that looked like a vendor and fell back to the default when nothing matched. A mistyped provider
 * (`omega login anthropc …`) therefore silently overwrote the real Anthropic credential. The three
 * outcomes below are distinguishable, so a caller can refuse before touching the store.
 */
export type VendorArgument =
  /** No vendor named at all — the caller's documented default (or an interactive picker) applies. */
  | { readonly kind: "none" }
  /** A vendor id or alias, given as a positional (`anthropic`) or a flag (`--gemini`). */
  | { readonly kind: "vendor"; readonly vendor: ConnectVendor }
  /** A token in vendor position that names no known vendor. NEVER treat this as the default. */
  | { readonly kind: "unknown"; readonly token: string };

/**
 * Flags on the credential surface whose NEXT token is a value, not a vendor. Without this, a key
 * that happens to spell a vendor alias (`--key claude-…`) would select the vendor it spells.
 * Keep in sync with the flags `auth-command.ts` reads via `valueAfter`.
 */
export const VENDOR_ARGUMENT_VALUE_FLAGS: readonly string[] = ["--key", "--vendor", "--provider", "--model", "--enterprise-url", "--client-id", "--account"];

/** Subcommands of `omega auth` that operators occasionally type after `omega login`. */
const AUTH_SUBCOMMAND_HINTS: Readonly<Record<string, string>> = {
  status: "omega auth status",
  logout: "omega auth logout",
  list: "omega auth list",
  providers: "omega auth providers",
  switch: "omega auth switch",
  remove: "omega auth remove",
  refresh: "omega auth refresh"
};

/**
 * Whether interactive menu input looks like a pasted API key or token (known key prefixes,
 * long hex strings, UUIDs, or high-entropy mixed tokens) rather than a menu selection or provider name.
 */
export function looksLikePastedCredential(input: string): boolean {
  const value = input.trim();
  if (value.length < 16) return false;
  if (/^(?:sk-|pk-|rk_|sk_(?:live|test)_|whsec_|gh[pousr]_|glpat-|hf_|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-|eyJ[A-Za-z0-9_-]{8,}\.)/i.test(value)) {
    return true;
  }
  if (/^(?:Bearer|Basic)\s+\S{10,}/i.test(value)) return true;
  if (/^[0-9a-f]{24,}$/i.test(value)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  if (/^[A-Za-z0-9]{16,}$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) return true;
  if (value.length >= 20 && /^[A-Za-z0-9._:/+=-]+$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) {
    return true;
  }
  return false;
}

/** Every token a user may legitimately type to name a vendor: ids first, then aliases. */
export function knownVendorTokens(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const tokens: string[] = [];
  for (const vendor of [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS]) {
    tokens.push(vendor);
    for (const alias of VENDOR_PROFILES[vendor].aliases ?? []) {
      tokens.push(alias);
    }
  }
  tokens.push(...configuredOAuthProviderIds(env));
  return tokens;
}

/**
 * Read the vendor argument out of a credential-command argv.
 *
 * Scans left to right, skipping the values of value-taking flags. A `--<token>` flag resolves as a
 * vendor when it names one and is otherwise ignored (the surface has its own method flags). The
 * first bare positional is the vendor position: it resolves, or it is reported as unknown.
 */
export function resolveVendorArgument(
  args: readonly string[],
  valueFlags: readonly string[] | undefined = VENDOR_ARGUMENT_VALUE_FLAGS,
  env: NodeJS.ProcessEnv = process.env
): VendorArgument {
  const skipValueOf = new Set(valueFlags ?? VENDOR_ARGUMENT_VALUE_FLAGS);
  const configured = new Set(configuredOAuthProviderIds(env));
  const resolveName = (name: string): ConnectVendor | undefined => vendorForBackend(name) ?? (configured.has(name as ConnectVendor) ? name as ConnectVendor : undefined);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (token === "--vendor" || token === "--provider") {
      const value = args[index + 1]?.trim();
      if (value === undefined || value.length === 0) return { kind: "unknown", token: "" };
      index += 1;
      const vendor = resolveName(value);
      return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token: value };
    }
    if (skipValueOf.has(token)) {
      index += 1; // the next token is this flag's value, never a vendor
      continue;
    }
    if (token.startsWith("--provider=") || token.startsWith("--vendor=")) {
      // `--provider=<name>` / `--vendor=<name>` names the vendor as `--provider <name>` / `--vendor <name>` does: never ignored.
      const value = token.slice(token.indexOf("=") + 1).trim();
      if (value.length === 0) return { kind: "unknown", token: "" };
      const vendor = resolveName(value);
      return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token: value };
    }
    if (token.startsWith("-")) {
      const vendor = resolveName(token.replace(/^-+/, ""));
      if (vendor !== undefined) {
        return { kind: "vendor", vendor };
      }
      continue; // a method flag (--api-key/--oauth/--reuse/…) or an unrelated option
    }
    if (token.trim().length === 0) {
      continue;
    }
    const vendor = resolveName(token);
    return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token };
  }
  return { kind: "none" };
}

/**
 * The refusal message for an unknown vendor (exit code {@link UNKNOWN_VENDOR_EXIT_CODE}). It names the offending token only
 * when it is a word within a typo of a vendor (lead ruling 337 (3); else `the <flag> name given (not shown)`, `flag` being
 * `--provider` or `vendor`), the closest vendors when one is within a typo, and every vendor the build supports, `more` included.
 */
export function unknownVendorMessage(token: string, command: string, flag = "vendor", more: readonly string[] = []): string {
  const gone = goneProviderAtSignIn(token, process.env); if (gone !== undefined) return `${gone}\n`;
  const ids = [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS, ...configuredOAuthProviderIds(), ...more].map((vendor) => {
    const aliases = VENDOR_PROFILES[vendor as ConnectVendor]?.aliases ?? [];
    return aliases.length > 0 ? `${vendor} (${aliases.join(", ")})` : vendor;
  });
  const known = knownVendorNames(more);
  const closest = closestProviderNames(token, known);
  const shown = shownProviderName(token, known);
  const subcommandHint = command === "login" ? AUTH_SUBCOMMAND_HINTS[token.trim().toLowerCase()] : undefined;
  const exampleLine = command === "auth logout"
    ? "Example: omega auth logout openai  (or omega auth logout --all; for custom providers, run omega providers remove <id>)\nTo sign out of the Future AGI Gateway run: omega logout\n"
    : `Example: omega ${command} anthropic --api-key  (prompts for the key without putting it on the command line; for a custom endpoint, run omega providers add --openai-compatible <url> --key-stdin)\n`;
  return (
    `Unsupported vendor${shown !== undefined ? ` '${shown}'` : `: ${providerNameNotShown(flag)}`}. Nothing was written; your stored credentials are unchanged.\n` +
    (subcommandHint !== undefined ? `Did you mean \`${subcommandHint}\`?\n` : "") +
    (closest.length > 0 ? `Closest: ${closest.join(", ")}.\n` : "") +
    (closest.length === 0 && command === "login" ? loginNameHint(token) : "") +
    `Supported vendors: ${ids.join(" · ")}\n` +
    exampleLine
  );
}

/** The first letters of a model's name and the vendor whose key it needs. */
const MODEL_NAME_VENDORS: readonly (readonly [RegExp, ConnectVendor])[] = [
  [/^(?:gpt-|chatgpt-|o[1-9](?:-|$))/u, "openai"],
  [/^(?:claude-|sonnet|opus|haiku)/u, "anthropic"],
  [/^gemini-/u, "google"],
  [/^grok-/u, "xai"],
  [/^deepseek-/u, "deepseek"],
  [/^(?:mistral-|codestral)/u, "mistral"]
];

/** The first letters of a key that only one vendor hands out. */
const KEY_VENDORS: readonly (readonly [string, ConnectVendor])[] = [
  ["sk-ant-", "anthropic"], ["sk-proj-", "openai"], ["sk-or-", "openrouter"], ["AIza", "google"], ["gsk_", "groq"], ["xai-", "xai"]
];

/** One line with the command that was meant, for what people type after `omega login` that is no vendor; else "". */
function loginNameHint(token: string): string {
  const word = token.trim().toLowerCase();
  if (word === "chatgpt" || word === "chat-gpt") {
    return "For a ChatGPT plan run: omega login openai-chatgpt. For an OpenAI API key run: omega login openai\n";
  }
  if (["list", "ls", "status", "show"].includes(word)) return "To see what is connected run: omega auth status\n";
  if (looksLikeSecretValue(token)) {
    const owner = KEY_VENDORS.find(([start]) => token.startsWith(start))?.[1];
    return `That looks like an API key. Name its vendor and paste the key when asked${owner === undefined ? ", for example" : ""}: omega login ${owner ?? "openai"}\n`;
  }
  const vendor = MODEL_NAME_VENDORS.find(([start]) => regExpTest(start, word))?.[1];
  return vendor === undefined ? "" : `That is the name of a model. Connect its vendor: omega login ${vendor}\n`;
}

/** How a refusal names where `args`' vendor came from: `--provider` / `--vendor` when given, else `vendor`. */
export function vendorNameFlag(args: readonly string[]): string {
  if (args.some((token) => token === "--provider" || token.startsWith("--provider="))) return "--provider";
  if (args.some((token) => token === "--vendor" || token.startsWith("--vendor="))) return "--vendor";
  return "vendor";
}

/**
 * The vendors whose model server answers with no key: a local Ollama or LM Studio (`VendorProfile.keyless`).
 * A key stored or set for one is still sent, for a server that asks for one.
 */
export const LOCAL_SERVER_VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless === true);

/** Every other vendor: it answers only once a credential (an API key, or a subscription login) is stored or set. */
export const API_KEY_VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless !== true);
/** Single-source count of Connect vendors that accept an API key. */
export const API_KEY_VENDOR_COUNT = API_KEY_VENDORS.length;

/**
 * The vendors that need an API key, as one comma-separated list. The login help, the full reference and the setup
 * help read it, and name {@link LOCAL_SERVER_VENDORS} in {@link localServerNote} instead, so no page lists a local
 * server among the vendors that need a key (SURF-09: together the two lists are CONNECT_VENDORS).
 */
export function vendorListText(): string {
  return API_KEY_VENDORS.join(", ");
}

/** `ollama and lmstudio`. */
export function localServerVendorsText(): string {
  const names = [...LOCAL_SERVER_VENDORS];
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

/**
 * The sentence every help page that speaks about credentials uses for the keyless vendors, so a page that says a
 * backend with no credential is refused also says which backends need none. help-keyless-claims.test.ts runs the
 * public help pages against it.
 */
export function localServerNote(): string {
  return `${localServerVendorsText()} ${LOCAL_SERVER_VENDORS.length === 1 ? "is a local model server and needs" : "are local model servers and need"} no key`;
}

/** The line the login, setup and full-reference help print after the API-key vendors: the vendors that need none. */
export function localServerLine(): string {
  return `Local model servers, no key needed: ${LOCAL_SERVER_VENDORS.join(", ")} (run \`omega chat --backend ${LOCAL_SERVER_VENDORS[0] ?? "ollama"}\`).`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { looksLikeSecretValue } from "../chat/credential-value.js";
import { regExpTest } from "../own-fields.js";
import { normalizeProviderId } from "../auth/keyring.js";

/**
 * Names people type for a vendor that are no vendor id or alias. They count only in `omega login`, where a person says which
 * vendor is meant, and never before a configured provider of the same name: they are no backend names.
 */
const EVERYDAY_VENDOR_NAMES: ReadonlyMap<string, ConnectVendor> = new Map(
  (
    [
      ["openai", ["open-ai", "chatgpt", "chat-gpt", "chatgpt-plus", "chatgpt-pro"]],
      ["anthropic", ["claude-pro", "claude-max", "claude-ai", "claude.ai"]],
      ["google", ["google-ai", "googleai", "google-gemini", "gemini-cli", "ai-studio", "aistudio"]],
      ["vertex", ["vertexai", "google-vertex"]],
      ["github-copilot", ["githubcopilot", "gh-copilot"]],
      ["xai", ["x.ai", "x-ai"]],
      ["moonshot", ["moonshotai", "moonshot-ai", "kimi-code"]],
      ["zai", ["z.ai", "z-ai", "zhipuai", "bigmodel"]],
      ["qwen", ["qwen-code"]],
      ["deepseek", ["deep-seek"]],
      ["mistral", ["mistralai", "mistral-ai"]],
      ["openrouter", ["open-router"]],
      ["huggingface", ["hugging-face"]],
      ["nvidia", ["nvidia-nim"]],
      ["together", ["together.ai", "together-ai"]],
      ["fireworks", ["fireworks.ai", "fireworks-ai"]],
      ["perplexity", ["perplexity-ai"]],
      ["snowflake-cortex", ["snowflake", "cortex"]],
      ["opencode", ["opencode-zen"]],
      ["azure", ["azureopenai"]],
      ["gitlab", ["gitlab-duo"]],
      ["digitalocean", ["digital-ocean"]]
    ] as const
  ).flatMap(([vendor, names]) => names.map((name) => [name, vendor] as const))
);

/** The names above that mean a subscription, not an API key: `omega login chatgpt` signs in with the account. */
const SUBSCRIPTION_NAMES: ReadonlySet<string> = new Set([
  "chatgpt", "chat-gpt", "chatgpt-plus", "chatgpt-pro", "claude-pro", "claude-max"
]);

/** The vendor an everyday name such as `chatgpt`, `snowflake` or `z.ai` means; undefined for every other name. */
export function vendorForEverydayName(name: string): ConnectVendor | undefined {
  return EVERYDAY_VENDOR_NAMES.get(name.trim().toLowerCase());
}

const knownVendorNames = (more: readonly string[] = []) =>
  [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS, ...more].map((vendor) => ({
    name: vendor,
    aliases: [...(VENDOR_PROFILES[vendor as ConnectVendor]?.aliases ?? []), ...[...EVERYDAY_VENDOR_NAMES].filter(([, of]) => of === vendor).map(([name]) => name)]
  }));

const LOGIN_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([...VENDOR_ARGUMENT_VALUE_FLAGS, "--org", "--resource", "--poll-interval-ms"]);

/**
 * The words of `omega login` with vendor ids in place of the names above, so that no code after this has to know them:
 * `chatgpt` becomes `openai --oauth` when no way to sign in is given, and `--vendor=snowflake` becomes `--vendor snowflake-cortex`.
 * The value of any other flag stays as it is.
 */
export function withVendorIds(args: readonly string[], env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
  let account = false;
  const idOf = (name: string): string | undefined => {
    const vendor = configured.has(name.trim()) ? undefined : vendorForEverydayName(name);
    if (vendor !== undefined && SUBSCRIPTION_NAMES.has(name.trim().toLowerCase())) account = true;
    return vendor;
  };
  const ids = args.flatMap((token, index) => {
    const before = args[index - 1] ?? "";
    if (LOGIN_FLAGS_WITH_VALUE.has(before) && before !== "--vendor" && before !== "--provider") return [token];
    if (token.startsWith("--vendor=")) return ["--vendor", idOf(token.slice("--vendor=".length)) ?? token.slice("--vendor=".length)];
    const flag = token.startsWith("--") ? "--" : "";
    const id = idOf(token.slice(flag.length));
    return [id === undefined ? token : `${flag}${id}`];
  });
  const way = ids.some((arg) => ["--api-key", "--key", "--key-stdin", "--oauth", "--reuse"].includes(arg) || arg.startsWith("--key="));
  return account && !way ? [...ids, "--oauth"] : ids;
}

/**
 * Whom the words of `omega login` name: the Future AGI gateway, a model provider, or nobody. Each word and each
 * `--<name>` counts wherever it stands, and a name within a typo of a provider's (`opneai`) counts as one, so that the
 * provider login refuses it and a key beside it is never sent to the gateway. The word behind `--api-key` is the gateway's
 * key unless it is a provider's name itself; the value of any other flag is no name.
 */
export function loginTarget(typed: readonly string[], env: NodeJS.ProcessEnv = process.env): "gateway" | "vendor" | undefined {
  const args = withVendorIds(typed, env);
  const isVendor = (name: string): boolean => vendorForBackend(name) !== undefined || regExpTest(CLAUDE_CODE_NAME, name);
  const isGateway = (name: string): boolean => normalizeProviderId(name) === "future-agi";
  for (let index = 0; index < args.length; index += 1) {
    const arg = (args[index] ?? "").trim();
    const value = args[index + 1];
    if (arg === "--vendor") return isGateway(value ?? "") ? "gateway" : "vendor";
    if (LOGIN_FLAGS_WITH_VALUE.has(arg)) {
      index += 1;
    } else if (arg === "--api-key" && value !== undefined && !value.startsWith("-")) {
      if (isVendor(value)) return "vendor";
      index += 1;
    } else if (!arg.startsWith("-") && isGateway(arg)) {
      return "gateway";
    } else {
      const name = /^(?:--)?([^-=][^=]*)$/u.exec(arg)?.[1];
      if (name !== undefined && (isVendor(name) || closestProviderNames(name, knownVendorNames()).length > 0)) return "vendor";
    }
  }
  return undefined;
}

/** The local Claude Code sign-in, which `omega login` takes beside the vendors. */
const CLAUDE_CODE_NAME = /^claude-(?:code|sub|subscription)$/iu;

/** The flags whose next word is a value in any form of `omega login`, those that only `--provider` takes (auth/cli-commands.ts) included. */
const ANY_LOGIN_FLAG_WITH_VALUE: ReadonlySet<string> = new Set([
  ...LOGIN_FLAGS_WITH_VALUE, "--token", "--base-url", "--gateway-url", "--authorize-url", "--token-url", "--device-url", "--scopes"
]);

/**
 * The refusal when `--vendor` names no vendor, or when another word of `args`, wherever it stands, names another one
 * (`openai --vendor=groq`, `--vendor=groq --provider openai`) or is a provider's name with a typing mistake: the key could go
 * to the wrong one. The gateway and `custom` count as names too. The word behind `--api-key` is the key unless it is a
 * provider's name itself, and the value of any other flag is no name. Every form of `omega login` that takes a key asks this.
 */
export function twoVendorsRefusal(typed: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const args = withVendorIds(typed, env);
  const at = args.indexOf("--vendor");
  if (at < 0) return undefined;
  const read = (words: readonly string[]): { readonly id?: string; readonly unknown?: string } => {
    const named = resolveVendorArgument(words, undefined, env);
    if (named.kind !== "unknown") return named.kind === "vendor" ? { id: named.vendor } : {};
    const id = regExpTest(CLAUDE_CODE_NAME, named.token) ? "anthropic" : normalizeProviderId(named.token);
    return id !== undefined ? { id } : { unknown: named.token };
  };
  const flag = read(args.slice(at, at + 2));
  if (flag.id === undefined) return unknownVendorMessage(flag.unknown ?? "", "login", "--vendor");
  const rest = [...args.slice(0, at), ...args.slice(at + 2)];
  for (const [index, word] of rest.entries()) {
    const before = rest[index - 1] ?? "";
    if (ANY_LOGIN_FLAG_WITH_VALUE.has(before) && before !== "--vendor" && before !== "--provider") continue;
    const other = read([word]);
    if (other.id !== undefined && other.id !== flag.id) {
      return `Two vendors are named, ${other.id} and ${flag.id}. Name one. Nothing was written.\n`;
    }
    if (other.unknown !== undefined && before !== "--api-key" && closestProviderNames(other.unknown, knownVendorNames()).length > 0) {
      return unknownVendorMessage(other.unknown, "login");
    }
  }
  return undefined;
}
