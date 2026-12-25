/**
 * `omega providers` — the user-facing surface of the credential plane and the registry.
 *
 *   omega providers list                       every configured account (NEVER a secret)
 *   omega providers catalog [<provider>]       every provider/endpoint/model Omega can route to
 *   omega providers add <provider> --key-stdin add an account
 *   omega providers edit <accountId> [--label <name>] [--endpoint <id>]
 *   omega providers rotate <accountId> (--key-stdin | interactive masked prompt) [--allow-unverified]
 *   omega providers remove <accountId>
 *   omega providers default <provider> <accountId>
 *   omega providers capabilities <ref>         what a route can do, and WHY we believe it
 *   omega providers check <ref> [--live] [--show-headers]   the key a route binds (sends nothing; --live asks the provider)
 *
 * ARGV DISCIPLINE: `--key-stdin` and the masked prompt are the supported ways to supply a key.
 * `--key <value>` is accepted (scripts exist) but WARNS, because argv is visible in `ps` output and
 * in shell history. `omega login` already refuses argv for OAuth material on exactly this reasoning.
 */
import {
  builtinModelRegistry,
  parseModelRef,
  MODEL_CAPABILITY_KEYS,
  type AuthMethodId,
  type ModelRegistry
} from "@omega/core";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { detectReusableLoginEntries, reusableLoginLabel } from "../chat/reusable-login.js";
import type { OmegaProviderStore } from "./provider-store.js";
import { describeAccount, type ProviderAccount, type ProviderSecretMaterial } from "./account.js";
import { boundApiKeyForLiveCheck, resolveModelSelection } from "./resolve-selection.js";
import { isLiveCheckRoute, liveCheckCustomModelsUrl, liveCheckHostMismatch, liveKeyCheck, vendorApiKeyCheckEndpoint, verifyVendorApiKey, type LiveCheckVendor, type VendorApiKeyVerification } from "./live-key-check.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog.js";
import { catalogBackedRegistry } from "./catalog-registry.js";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../connect/backend.js";
import { readStdinBounded } from "../stdin-input.js";

export interface ProvidersCommandIo {
  readonly stdout: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: OmegaProviderStore;
  readonly registry?: ModelRegistry;
  /** Where the models.dev cache lives. Defaults to the profile-scoped Connect home. */
  readonly cacheDir?: string;
  /** Injected for tests; defaults to reading stdin to EOF. */
  readonly readStdin?: () => Promise<string>;
  /**
   * A person sits at the terminal: `add` and `rotate` without a key, and `--key-stdin` with nothing piped in, ask for it
   * with hidden input. Otherwise the command never waits.
   */
  readonly isTty?: boolean;
  /** Injected for tests; defaults to the hidden prompt of `omega login`. A number is the exit code of a cancelled one. */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean }) => Promise<string | number>;
  /** Injected network seam for credential verification. */
  readonly fetch?: typeof fetch;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

/** The hidden prompt of `omega login`; the exit code when the person presses Ctrl-C (130) or closes the input (1). */
async function askHidden(question: string, prompt?: ProvidersCommandIo["prompt"]): Promise<string | number> {
  const { readLine, closeInteractivePrompt, PromptInterruptedError } = await import("../auth-command.js");
  try {
    return await (prompt ?? readLine)(question, { masked: true });
  } catch (error) {
    if (error instanceof PromptInterruptedError) return error.signal === "SIGINT" ? 130 : 1;
    throw error;
  } finally {
    if (prompt === undefined) closeInteractivePrompt();
  }
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY === true) {
    // Nothing is piped in: without a word, a person sees a command that hangs.
    process.stderr.write(`Waiting for the key: paste it, press Enter, then ${process.platform === "win32" ? "Ctrl+Z and Enter" : "Ctrl+D"}.\n`);
  }
  return readStdinBounded(process.stdin);
}

const PROVIDERS_USAGE = [
  "omega provider <list|catalog|add|edit|rotate|remove|default|capabilities|check>",
  "",
  "  list          show configured provider accounts",
  "  catalog       show the known provider/model catalog",
  "  add           add a provider account (add --openai-compatible <base-url> [--auth-env NAME] [--discover]: a custom endpoint)",
  "  edit          change an account label or endpoint in place",
  "  rotate        check and replace an account's stored API key (--allow-unverified saves one that the vendor rejects)",
  "  remove        remove a provider account, or a custom provider by id (alias: rm)",
  "  default       set the default provider account",
  "  capabilities  show a provider's resolved capabilities (alias: caps)",
  "  check         resolve a model reference to its key (add --live to check it with the vendor or your own endpoint, --show-headers to list the headers sent)",
  "",
  "  (`omega providers` is the same command. discover <id> lists a custom provider's /models into ~/.omega/models.json; confirm <id> --base-url <address> puts a provider of this project's file in use.)",
  ""
].join("\n");

export async function providersCommand(
  args: readonly string[],
  io: ProvidersCommandIo
): Promise<number> {
  const write = (line: string): void => {
    io.stdout.write(`${line}\n`);
  };
  const warn = (line: string): void => {
    (io.stderr ?? io.stdout).write(`${line}\n`);
  };
  const env = io.env ?? process.env;
  const store = io.store ?? accountStore(env);
  // The catalog is layered in wherever it is available; without it every model capability resolves
  // `unknown`, which is safe but uninformative. Offline-first: a missing cache is not an error.
  const registry =
    io.registry ??
    (await catalogBackedRegistry({ env, ...(io.cacheDir !== undefined ? { cacheDir: io.cacheDir } : {}) }))
      .registry;
  const sub = args[0] ?? "list"; const custom = await customProviderCommand(args, io, registry); if (custom !== undefined) return custom; // add --openai-compatible · discover · remove <custom id>

  // `--help` is a help request, not an unknown subcommand: render the inventory and exit 0.
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    write(PROVIDERS_USAGE);
    return 0;
  }

  // With a saved profile: the line on stderr that names the home of the account.
  const saying = async (change: () => Promise<number>, id?: string): Promise<number> => {
    const other = await noteAccountHome(store, id);
    const code = await change();
    if (code === 0 && other !== undefined) warn(`omega: ${other}`);
    if (code === 0 && sub === "add" && io.store === undefined && !env.OMEGA_PROVIDERS_FILE?.trim()) noteSavedProfileHome(env, io.stderr ?? process.stderr);
    return code;
  };
  const before = (account: ProviderAccount) => keysBeforeAccount({ account, registry, env, store: io.store });
  switch (sub) {
    case "list":
      return await listAccounts({ args, store, env, before, write, json: args.includes("--json") });
    case "catalog":
      return catalog({ args, registry, env, write, json: args.includes("--json") });
    case "add":
      return await saying(() => addAccount({ args, store, registry, before, write, warn, io }));
    case "edit":
      return await saying(() => editAccount({ args, store, registry, write, warn, io }), args[1]);
    case "rotate":
      return await saying(() => rotateAccount({ args, store, registry, write, warn, io }), rotatedAccountId(args));
    case "remove":
    case "rm":
      return await saying(() => removeAccount({ args, store, registry, write, warn }), args[1]);
    case "default":
      return await saying(() => setDefault({ args, store, before, write, warn }), args[2]);
    case "capabilities":
    case "caps":
      return capabilities({ args, registry, write, warn, json: args.includes("--json") });
    case "check":
      return await check({ args, ...(io.store !== undefined ? { store: io.store } : {}), registry, env, write, warn });
    default:
      warn(`Unknown subcommand "${sub}".${subcommandHint(sub, args[1], registry)}\n${PROVIDERS_USAGE}`);
      return 1;
  }
}

/**
 * A vendor key read from the environment: the same lookup `omega auth status`, `omega doctor` and chat
 * use ({@link vendorEnvApiKey}). Only the variable NAME is reported, never its value.
 */
export interface EnvironmentProviderCredential {
  readonly providerId: string;
  readonly envVar: string;
  readonly stored: false;
}

export function environmentProviderCredentials(
  env: Readonly<Record<string, string | undefined>>
): EnvironmentProviderCredential[] {
  const found: EnvironmentProviderCredential[] = [];
  for (const vendor of CONNECT_VENDORS) {
    const fromEnv = vendorEnvApiKey(vendor, env);
    if (fromEnv !== undefined) found.push({ providerId: vendor, envVar: fromEnv.envVar, stored: false });
  }
  return found;
}

async function listAccounts(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly before: KeysBeforeOf;
  readonly write: (line: string) => void;
  readonly json: boolean;
}): Promise<number> {
  const view = await input.store.list();
  const environment = environmentProviderCredentials(input.env);
  if (input.json) {
    // The view is `ProviderAccount[]` + defaults. There is no secret field to redact, by design;
    // `environment` names the variables only.
    input.write(JSON.stringify({ ...view, environment, ...customProvidersJsonField(input.env) }, null, 2));
    return 0;
  }
  if (view.accounts.length === 0 && environment.length === 0) {
    input.write("No provider accounts configured. Add one: omega provider add <provider> --key-stdin");
    const env = input.env as NodeJS.ProcessEnv;
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    const detected = detectReusableLoginEntries({
      ...(home ? { home } : {}),
      ...(env.CODEX_HOME?.trim() ? { codexHome: env.CODEX_HOME.trim() } : {}),
      ...(env.CLAUDE_CONFIG_DIR?.trim() ? { claudeConfigDir: env.CLAUDE_CONFIG_DIR.trim() } : {}),
      env
    }).filter((entry) => entry.source === "file");
    if (detected.length > 0) {
      input.write(`  found, not used yet: ${detected.map((entry) => reusableLoginLabel(entry.vendor)).join(", ")}`);
    }
    for (const line of customProvidersListLines({ env })) input.write(line);
    return 0;
  }
  const notes: string[] = []; // which key a chat uses instead of an account
  const unused = new Set<string>();
  if (view.accounts.length > 0) {
    input.write(`${view.accounts.length} account(s):`);
    for (const providerId of new Set(view.accounts.map((account) => account.providerId))) {
      const ofProvider = view.accounts.filter((account) => account.providerId === providerId);
      const first = ofProvider.find((account) => account.id === view.defaults[providerId]) ?? ofProvider[0]!;
      const before = await input.before(first);
      const text = keysBeforeText(before, first);
      if (text !== undefined) notes.push(text);
      if (neverUsed(before)) unused.add(providerId);
    }
    for (const account of view.accounts) {
      const isDefault = view.defaults[account.providerId] === account.id && !unused.has(account.providerId);
      input.write(`  ${isDefault ? "*" : " "} ${describeAccount(account)}`);
    }
  } else {
    input.write("No stored provider accounts.");
  }
  if (environment.length > 0) {
    input.write("");
    input.write("From the environment (env, not stored):");
    for (const credential of environment) {
      input.write(`    ${credential.providerId}  apiKey (env ${credential.envVar})`);
    }
  }
  input.write("");
  input.write(view.accounts.length > 0 ? "* = this provider's default. Keys are never printed." : "Keys are never printed."); for (const note of notes) input.write(note); for (const line of customProvidersListLines({ env: input.env as NodeJS.ProcessEnv })) input.write(line);
  return 0;
}

function catalog(input: {
  readonly args: readonly string[];
  readonly registry: ModelRegistry; readonly env: NodeJS.ProcessEnv;
  readonly write: (line: string) => void;
  readonly json: boolean;
}): number {
  if (input.args.includes("--help") || input.args.includes("-h")) {
    input.write("Usage: omega provider catalog [<provider>] [--json]\n\n  every provider, endpoint and model Omega can route to; name a provider (or alias) to narrow it");
    return 0;
  }
  // The filter is the first POSITIONAL after `catalog`: taking args[1] blindly made `catalog --json`
  // filter on a provider named "--json" and print [] (MZ-08).
  const only = input.args.slice(1).find((arg) => !arg.startsWith("-"));
  const providers = input.registry
    .listProviders()
    .filter((provider) => only === undefined || provider.id === input.registry.providerId(only));
  if (input.json) {
    input.write(
      JSON.stringify(
        providers.map((provider) => ({
          id: provider.id,
          label: provider.label,
          aliases: provider.aliases,
          keyless: provider.keyless === true,
          endpoints: input.registry.listEndpoints(provider.id).map((endpoint) => ({
            id: endpoint.id,
            label: endpoint.label,
            transport: endpoint.transport,
            baseUrl: endpoint.baseUrl,
            authMethods: endpoint.authMethods,
            defaultModel: endpoint.defaultModel,
            modelAllowlist: endpoint.modelAllowlist
          })),
          models: input.registry.listModelIds(provider.id)
        })),
        null,
        2
      )
    );
    return 0;
  }
  for (const provider of providers) {
    input.write(`${provider.id}  ${provider.label}${provider.keyless === true ? "  (keyless, local)" : ""}`);
    for (const endpoint of input.registry.listEndpoints(provider.id)) {
      const models = endpoint.modelAllowlist ?? input.registry.listModelIds(provider.id);
      const shown = models.slice(0, 6).join(", ");
      const more = models.length > 6 ? `, … (${models.length})` : "";
      input.write(
        `    ${provider.id}/${endpoint.id}  ${endpoint.transport}  auth=${endpoint.authMethods.join("|")}  default=${endpoint.defaultModel ?? "-"}`
      );
      if (models.length > 0) input.write(`        models: ${shown}${more}`);
    }
  }
  if (only === undefined) for (const line of addedProviderCatalogLines(input.env)) input.write(line); return 0;
}

async function addAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly before: KeysBeforeOf;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly io: ProvidersCommandIo;
}): Promise<number> {
  const requested = input.args[1];
  if (requested === undefined) {
    input.warn("Usage: omega provider add <provider> [--endpoint <id>] [--label <name>] --key-stdin");
    return 1;
  }
  const provider = input.registry.provider(requested);
  if (provider === undefined) {
    const closest = closestProviderNames(requested, input.registry.listProviders().map((candidate) => ({ name: candidate.id, aliases: candidate.aliases })));
    input.warn(
      `Unknown provider "${maskEchoedSpan(requested)}".${closest.length > 0 ? ` Closest: ${closest.join(", ")}.` : ""} See: omega provider catalog. Known: ${maskEchoedSpan(input.registry
        .listProviders()
        .map((candidate) => candidate.id)
        .join(", "))}.`
    );
    return 1;
  }
  const endpointId = valueAfter(input.args, "--endpoint");
  if (endpointId !== undefined && input.registry.endpoint(provider.id, endpointId) === undefined) {
    input.warn(
      `Provider "${maskEchoedSpan(provider.id)}" has no endpoint "${maskEchoedSpan(endpointId)}". Known: ${maskEchoedSpan(input.registry.endpointIds(provider.id).join(", "))}.`
    );
    return 1;
  }

  let material: ProviderSecretMaterial;
  let authMethod: AuthMethodId;
  const inline = await keyArgument(input.args, async () => (await input.store.accountsFor(provider.id)).length > 0);
  if (provider.keyless === true && !input.args.includes("--key-stdin") && inline === undefined) {
    material = { kind: "none" };
    authMethod = "none";
  } else {
    let raw: string | undefined;
    if (input.args.includes("--key-stdin")) {
      if (input.io.readStdin !== undefined) {
        raw = (await input.io.readStdin()).trim();
      } else if (input.io.prompt !== undefined || (input.io.isTty ?? Boolean(process.stdin.isTTY))) {
        const answer = await askHidden("Paste API key (input hidden): ", input.io.prompt);
        if (typeof answer === "number") {
          input.warn("Cancelled; nothing stored.");
          return answer;
        }
        raw = answer.trim();
      } else {
        raw = (await readAllStdin()).trim();
      }
    } else if (inline !== undefined) {
      // Not removed — scripts exist — but argv is visible in `ps` and in shell history.
      input.warn(
        "warning: --key puts the credential in process arguments, which are visible to other " +
          "processes and recorded in shell history. Prefer --key-stdin."
      );
      raw = inline.trim();
    } else if (input.io.isTty === true) {
      const answer = await askHidden(`Paste your ${provider.id} API key (input hidden): `, input.io.prompt);
      if (typeof answer === "number") {
        input.warn("Cancelled; nothing stored.");
        return answer;
      }
      raw = pastedApiKey(answer);
      const vendor = CONNECT_VENDORS.find((id) => id === provider.id);
      const refusal = vendor !== undefined && endpointId === undefined ? incompleteApiKeyNotice(vendor, raw) ?? await apiKeyRefusalNotice(vendor, raw, { env: input.io.env ?? process.env, ...(input.io.fetch !== undefined ? { fetch: input.io.fetch } : {}) }) : undefined;
      if (refusal !== undefined) {
        input.warn(refusal);
        return 1;
      }
    }
    if (raw === undefined || raw.length === 0) {
      input.warn(noKeySupplied(provider.id));
      return 1;
    }
    material = { kind: "api-key", secret: new RedactedSecret(raw, `${provider.id}-api-key`) };
    authMethod = "api-key";
  }

  const account = await input.store.addAccount({
    providerId: provider.id,
    ...(endpointId !== undefined ? { endpointId } : {}),
    label: valueAfter(input.args, "--label") ?? `${provider.label} key`,
    authMethod,
    material,
    ...(input.args.includes("--default") ? { makeDefault: true } : {})
  });
  // The RESPONSE is a ProviderAccount: there is no field on it that could carry the key back out.
  input.write(`Added ${describeAccount(account)}`);
  if ((await input.store.accountsFor(provider.id))[0]?.id === account.id) {
    const before = await input.before(account);
    if (before.other.some((key) => key.source !== "variable")) input.warn(`omega: ${keysBeforeText(before, account)} ${keysBeforeAdvice(before)}`);
  }
  return 0;
}

async function editAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly io: ProvidersCommandIo;
}): Promise<number> {
  const accountId = input.args[1];
  if (accountId === undefined) {
    input.warn("Usage: omega provider edit <accountId> [--label <name>] [--endpoint <id>]");
    return 1;
  }
  const account = await input.store.account(accountId);
  if (account === undefined) {
    input.warn(`No account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  if (account.provenance === "connect-v1") {
    input.warn(`"${maskEchoedSpan(accountId)}" comes from the legacy connect.json store and is read-only here. Use: omega logout ${maskEchoedSpan(account.providerId)}`);
    return 1;
  }
  const refusal = editRefusal(input.args.slice(2), account.providerId, isProvidersRegistryInvocation(["edit", account.providerId], input.io.env !== undefined ? { env: input.io.env } : {}));
  if (refusal !== undefined) {
    input.warn(refusal);
    return 1;
  }
  const endpointId = valueAfter(input.args, "--endpoint");
  if (endpointId !== undefined && input.registry.endpoint(account.providerId, endpointId) === undefined) {
    input.warn(`Provider "${maskEchoedSpan(account.providerId)}" has no endpoint "${maskEchoedSpan(endpointId)}". Known: ${maskEchoedSpan(input.registry.endpointIds(account.providerId).join(", "))}.`);
    return 1;
  }
  const label = valueAfter(input.args, "--label");
  if (label === undefined && endpointId === undefined) {
    input.warn("Usage: omega provider edit <accountId> [--label <name>] [--endpoint <id>]");
    return 1;
  }
  const updated = await input.store.updateAccount(accountId, { ...(label !== undefined ? { label } : {}), ...(endpointId !== undefined ? { endpointId } : {}) });
  if (updated === undefined) {
    input.warn(`Could not update account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  input.write(`Updated ${describeAccount(updated)}`);
  return 0;
}

/**
 * Why `omega provider edit <account>` changes nothing: `words` ask for more than a label or an endpoint, which is all an
 * account has. Else `undefined`. The value of a flag can be a secret (a header), so only the flag's name is shown.
 */
function editRefusal(words: readonly string[], providerId: string, isCustom: boolean): string | undefined {
  const flags = new Set<string>();
  let extraWord = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const name = word.split("=")[0]!;
    if (name === "--label" || name === "--endpoint") {
      if (word === name && words[index + 1]?.startsWith("--") === false) index += 1;
    } else if (word.startsWith("-")) flags.add(maskEchoedSpan(name));
    else extraWord = true;
  }
  if (flags.size > 0) {
    return `Nothing was changed: an account has only a --label and an --endpoint to edit, not ${[...flags].join(", ")}. ` +
      (isCustom
        ? `To change the provider itself run: omega provider edit ${maskEchoedSpan(providerId)} [--openai-compatible <base-url>] [--header Name=Value] [--default-model <id>]`
        : "For an address, headers or a default model of your own add a provider: omega provider add --openai-compatible <base-url>");
  }
  return extraWord ? 'Nothing was changed: there is a word too many. Put a label with spaces in quotes: --label "My key"' : undefined;
}

async function rotateAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly io: ProvidersCommandIo;
}): Promise<number> {
  const accountId = rotatedAccountId(input.args);
  if (accountId === undefined) {
    input.warn("Usage: omega provider rotate <accountId> [--key-stdin] [--allow-unverified]");
    return 1;
  }
  const account = await input.store.account(accountId);
  if (account === undefined) {
    input.warn(`No account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  if (account.provenance === "connect-v1") {
    input.warn(`"${maskEchoedSpan(accountId)}" comes from the legacy connect.json store and is read-only here. Use: omega logout ${maskEchoedSpan(account.providerId)}`);
    return 1;
  }
  if (account.authMethod !== "api-key" && account.authMethod !== "none") {
    input.warn(`"${maskEchoedSpan(accountId)}" is a sign-in account (${account.authMethod}), so it has no API key to replace. Add a key with: omega provider add ${maskEchoedSpan(account.providerId)}`);
    return 1;
  }
  let raw: string | undefined;
  if (input.args.includes("--key-stdin")) {
    raw = (await (input.io.readStdin ?? readAllStdin)()).trim();
  } else if (valueAfter(input.args, "--key") !== undefined) {
    input.warn("warning: --key puts the credential in process arguments, which are visible to other processes and recorded in shell history. Prefer a masked prompt or --key-stdin.");
    raw = valueAfter(input.args, "--key")!.trim();
  } else if (input.io.prompt !== undefined || input.io.isTty === true) {
    const answer = await askHidden("New API key: ", input.io.prompt);
    if (typeof answer === "number") {
      input.warn("Cancelled; the old key is still active.");
      return answer;
    }
    raw = answer.trim();
  }
  if (raw === undefined || raw.length === 0) {
    input.warn("No key supplied. Run interactively for a masked prompt or pipe it in: printf %s \"$KEY\" | omega provider rotate <accountId> --key-stdin");
    return 1;
  }
  // Such a key fails before it is sent, which the check cannot tell from a missing connection.
  if (/[^\t\x20-\x7e\x80-\xff]/u.test(raw)) {
    input.warn("The new key has a line break or another character that cannot be sent, so it was not saved. The old key is still active. Copy the key again.");
    return 1;
  }
  const verification = await checkReplacementKey(account, raw, input);
  const refusal = keyRefusal(verification);
  const vendor = maskEchoedSpan(account.providerId);
  if (refusal !== undefined && !input.args.includes("--allow-unverified")) {
    input.warn(`${vendor} rejected the new key (${maskEchoedSpan(refusal)}). The old key is still active. To save the new key all the same, add --allow-unverified.`);
    return 1;
  }
  const updated = await input.store.replaceSecret(accountId, { kind: "api-key", secret: new RedactedSecret(raw, `${account.providerId}-api-key`) });
  if (updated === undefined) {
    input.warn(`Could not rotate account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  input.write(
    `Rotated ${describeAccount(updated)}. The old key was replaced` +
      (verification.status === "verified"
        ? " after verification."
        : refusal !== undefined
          ? `, although ${vendor} rejected the new key (${maskEchoedSpan(refusal)}).`
          : `, and the new key was not checked (${maskEchoedSpan(verification.reason ?? "")}).`) +
      " A chat that is already open uses the old key until you restart it."
  );
  if (refusal === undefined && verification.status !== "verified") input.warn(`omega: The new ${vendor} key was saved, not checked (${maskEchoedSpan(verification.reason ?? "")}).`);
  return 0;
}

/** The account in `rotate`'s words; its two flags without a value can stand before it. */
const rotatedAccountId = (args: readonly string[]): string | undefined =>
  args.slice(1).find((word) => word !== "--allow-unverified" && word !== "--key-stdin");

/**
 * How the provider refused the new key, or undefined when it did not, or when nothing says so: a 401, or a 400 or 403
 * with a sentence that calls the key wrong. (Google and xAI answer a wrong key with a 400.) A key that only lacks the
 * permission for the check is no wrong key. Every other answer, and none at all, says nothing about the key.
 */
function keyRefusal(verification: VendorApiKeyVerification): string | undefined {
  if (verification.status === "rejected")
    return `HTTP ${verification.httpStatus}${verification.reason === undefined ? "" : `: ${verification.reason}`}`;
  if (verification.status !== "offline" || ![400, 403].includes(verification.httpStatus ?? 0)) return undefined;
  const said = verification.vendorReason ?? "";
  const wrong = said.split(/[.!?;\n]+/u).some((sentence) => regExpTest(A_KEY, sentence) && regExpTest(IS_WRONG, sentence) && !regExpTest(LACKS_PERMISSION, sentence));
  return wrong ? `HTTP ${verification.httpStatus}: ${said}` : undefined;
}

const A_KEY = /\b(?:api[\s_-]?key|key|token|credentials?)\b/iu;
const IS_WRONG = /\b(?:invalid|incorrect|wrong|expired|revoked|disabled|deactivated|leaked|unknown|not (?:valid|found|recogni[sz]ed|authorized)|does not exist|no such)\b/iu;
const LACKS_PERMISSION = /\b(?:permissions?|scopes?|restricted|restrictions?)\b/iu;

/**
 * Checks a replacement key as `omega login` checks a new one, and says why when it cannot. An account on an endpoint of
 * its own holds a key for that host, so nothing is sent to the vendor's.
 */
async function checkReplacementKey(
  account: ProviderAccount,
  key: string,
  input: { readonly registry: ModelRegistry; readonly io: ProvidersCommandIo }
): Promise<VendorApiKeyVerification> {
  const vendor = CONNECT_VENDORS.find((candidate) => candidate === account.providerId);
  if (vendor === undefined) return { status: "unsupported", reason: `Omega has no key check for ${account.providerId}` };
  const checkUrl = vendorApiKeyCheckEndpoint(vendor)?.url;
  const ownUrl = account.endpointId === undefined
    ? undefined
    : input.registry.endpoint(account.providerId, account.endpointId)?.baseUrl;
  if (checkUrl !== undefined && ownUrl !== undefined && hostOf(ownUrl) !== hostOf(checkUrl)) {
    return { status: "unsupported", reason: `the account uses ${hostOf(ownUrl) ?? "its own endpoint"}, not ${hostOf(checkUrl)}` };
  }
  return await verifyVendorApiKey(vendor, key, {
    env: input.io.env ?? process.env,
    ...(input.io.fetch !== undefined ? { fetch: input.io.fetch } : {})
  });
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

async function removeAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const accountId = input.args[1];
  if (accountId === undefined) {
    input.warn("Usage: omega provider remove <accountId>");
    return 1;
  }
  const before = await input.store.list();
  const account = before.accounts.find((candidate) => candidate.id === accountId);
  if (account?.provenance === "connect-v1") {
    input.warn(
      `"${maskEchoedSpan(accountId)}" comes from the legacy connect.json store and is read-only here. Use: omega logout ${maskEchoedSpan(account.providerId)}`
    );
    return 1;
  }
  if (!(await input.store.removeAccount(accountId))) {
    input.warn(`No account "${maskEchoedSpan(accountId)}".${await accountsHint(input, accountId, (id) => `omega provider remove ${id}`)}`);
    return 1;
  }
  input.write(`Removed ${accountId}.`);
  if (account === undefined || before.defaults[account.providerId] !== accountId) return 0;
  // It was the default: name the new one, on stderr, since a script may read the line above. A model can still use another
  // key (an environment variable or a key file goes before a stored key), so name the command that shows which.
  const { providerId } = account;
  const after = await input.store.list();
  const next = after.accounts.find((candidate) => candidate.id === after.defaults[providerId]);
  input.warn(next !== undefined ? `  The default ${providerId} account is now ${describeAccount(next)}` : `  No stored ${providerId} account is left.`);
  const example = exampleReference(providerId, input.registry, "check");
  if (example !== "") input.warn(`  To see which key a model uses now, check the model.${example}`);
  return 0;
}

async function setDefault(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly before: KeysBeforeOf;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const [, providerId, accountId] = input.args;
  if (providerId === undefined || accountId === undefined) {
    input.warn(`Usage: omega provider default <provider> <accountId>${providerId === undefined ? "" : await accountsHint(input, providerId, (id) => `omega provider default ${providerId} ${id}`)}`);
    return 1;
  }
  const notUsed = await defaultNotUsed(input.store, providerId, accountId);
  if (notUsed !== undefined) {
    input.warn(notUsed);
    return 1;
  }
  const account = await input.store.account(accountId);
  const before = account?.providerId === providerId ? await input.before(account) : undefined;
  const first = before === undefined ? undefined : keysBeforeText(before, account!);
  if (before !== undefined && neverUsed(before)) {
    input.warn(`${first} The default was not changed. ${keysBeforeAdvice(before)}`);
    return 1;
  }
  if (!(await input.store.setDefault(providerId, accountId))) {
    input.warn(`"${maskEchoedSpan(accountId)}" is not an account for provider "${maskEchoedSpan(providerId)}".`);
    return 1;
  }
  input.write(`${providerId} now defaults to ${accountId}.`);
  if (first !== undefined) input.warn(`omega: ${first} ${keysBeforeAdvice(before!)}`);
  const signIn = before === undefined ? undefined : signInNotUsedText(before);
  if (signIn !== undefined) input.warn(`omega: ${signIn}`);
  return 0;
}

function capabilities(input: {
  readonly args: readonly string[];
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly json: boolean;
}): number {
  const raw = input.args[1];
  if (raw === undefined) {
    input.warn("Usage: omega provider capabilities <provider>/<endpoint>/<model>");
    return 1;
  }
  const parsed = parseModelRef(raw, {
    providerIds: (candidate) => input.registry.providerId(candidate),
    endpointIds: (providerId) => input.registry.endpointIds(providerId)
  });
  if (parsed.kind !== "ref") {
    input.warn(
      parsed.kind === "error"
        ? parsed.message
        : `"${maskEchoedSpan(raw)}" is a bare model id. Qualify it: <provider>/<model> or <provider>/<endpoint>/<model>.${exampleReference(raw, input.registry, "capabilities")}`
    );
    return 1;
  }
  const routing = input.registry.resolveRoute({ ref: withWholeModelId(parsed.ref, input.registry), allowUnlistedModel: true });
  if (!routing.ok) {
    input.warn(routing.message);
    return 1;
  }
  const route = routing.route;
  if (input.json) {
    input.write(
      JSON.stringify(
        {
          ref: route.ref,
          transport: route.transport,
          baseUrl: route.endpoint.baseUrl,
          modelKnown: route.modelKnown,
          status: route.status,
          limits: route.limits,
          price: route.price,
          capabilities: route.capabilities
        },
        null,
        2
      )
    );
    return 0;
  }
  input.write(
    `${route.ref.providerId}/${route.ref.endpointId}/${route.ref.modelId}   transport=${route.transport}` +
      `   catalogued=${route.modelKnown ? "yes" : "NO (all model capabilities unknown)"}`
  );
  input.write("");
  for (const key of MODEL_CAPABILITY_KEYS) {
    const capability = route.capabilities[key];
    const note = capability.note !== undefined ? `  — ${capability.note}` : "";
    input.write(`  ${key.padEnd(22)} ${capability.value.padEnd(8)} ${capability.source.padEnd(10)}${note}`);
  }
  input.write("");
  input.write(
    `  limits: context=${route.limits.contextTokens?.value ?? "unknown"}` +
      `  input=${route.limits.inputTokens?.value ?? "unknown"}` +
      `  output=${route.limits.outputTokens?.value ?? "unknown"}`
  );
  return 0;
}

/**
 * Resolve a reference all the way to a bound provider, WITHOUT sending a request: the key is found, not checked. With
 * `--live` (Anthropic and OpenAI), one GET to the vendor's models endpoint with that key says whether the vendor
 * accepts it: active (exit 0), refused, unreachable or not checked (exit 1).
 */
async function check(input: {
  readonly args: readonly string[];
  readonly store?: OmegaProviderStore; // else the one whose key a request to that provider sends
  readonly registry: ModelRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const raw = input.args.slice(1).find((arg) => !arg.startsWith("--"));
  const live = input.args.includes("--live");
  const showHeaders = input.args.includes("--show-headers");
  if (raw === undefined) {
    input.warn("Usage: omega provider check <provider>/<endpoint>/<model> [--live] [--show-headers]");
    return 1;
  }
  const parsed = parseModelRef(raw, {
    providerIds: (candidate) => input.registry.providerId(candidate),
    endpointIds: (providerId) => input.registry.endpointIds(providerId)
  });
  if (parsed.kind !== "ref") {
    input.warn(`"${maskEchoedSpan(raw)}" is not a qualified model reference.${exampleReference(raw, input.registry, "check")}`);
    return 1;
  }
  if (live) requirePermittedModel(input.env, parsed.ref.modelId, parsed.ref.providerId);
  if (live) requirePermittedProvider(input.env, parsed.ref.providerId);
  const wire = showHeaders ? recordedNotSent() : undefined;
  const resolution = await resolveModelSelection({
    selection: { ref: withWholeModelId(parsed.ref, input.registry) },
    ...(input.store !== undefined ? { store: input.store } : {}),
    registry: input.registry,
    env: input.env,
    ...(wire !== undefined ? { fetch: wire.fetch } : {})
  });
  if (!resolution.ok) {
    input.warn(`${maskEchoedSpan(resolution.code)}: ${maskEchoedSpan(resolution.message)}`);
    return 1;
  }
  if (wire !== undefined) {
    const { providerId: vendor, modelId: model } = resolution.route.ref;
    for (const line of await builtInHeaderLines({ provider: resolution.provider, wire, vendor, model, env: input.env })) input.write(maskEchoedSpan(line));
  }
  const route = resolution.route.ref;
  const name = `${route.providerId}/${route.endpointId}/${route.modelId}`;
  const account = resolution.account !== undefined ? `  account=${resolution.account.id}` : "";
  const credential = `credential=${resolution.credentialSource}${account}`;
  const checkable = isLiveCheckRoute(route.providerId, route.endpointId);
  if (live && !checkable) {
    input.warn(`--live checks anthropic, openai, and openrouter keys on their api endpoints; ${maskEchoedSpan(`${route.providerId}/${route.endpointId}`)} is not one of them. Without --live, check resolves the key and sends nothing.`);
    return 1;
  }
  if (!live) {
    if (resolution.credentialSource === "keyless") {
      input.write(`ok  ${name}  transport=${resolution.route.transport}  ${credential}`);
      return 0;
    }
    const offer = checkable ? "; add --live to check it" : "";
    input.write(`key found  ${name}  transport=${resolution.route.transport}  ${credential}  (not checked with ${route.providerId}${offer})`);
    return 0;
  }
  const vendor = route.providerId as LiveCheckVendor;
  const checkEnv = input.env ?? process.env;
  const envBaseOverride = vendor === "anthropic"
    ? (checkEnv.ANTHROPIC_BASE_URL?.trim() || undefined)
    : vendor === "openai"
      ? (checkEnv.OPENAI_BASE_URL?.trim() || undefined)
      : vendor === "openrouter"
        ? (checkEnv.OPENROUTER_BASE_URL?.trim() || undefined)
        : undefined;
  const target = {
    label: `${route.providerId}/${route.endpointId}`,
    baseUrl: envBaseOverride ?? (resolution.route.endpoint.baseUrl as unknown),
    ...(envBaseOverride !== undefined ? { allowCustomBaseUrl: true as const } : {})
  };
  const mismatch = envBaseOverride !== undefined
    ? (liveCheckCustomModelsUrl(vendor, envBaseOverride) === undefined
        ? liveCheckHostMismatch(vendor, target.label, target.baseUrl)
        : undefined)
    : liveCheckHostMismatch(vendor, target.label, target.baseUrl);
  if (mismatch !== undefined) {
    input.write(maskEchoedSpan(`not checked  ${name}  ${credential}`));
    input.write(maskEchoedSpan(mismatch));
    return 1;
  }
  const blocked = localOnlyCheckRefusal(target.baseUrl, input.env);
  if (blocked !== undefined) {
    input.warn(blocked);
    return 1;
  }
  const key = await boundApiKeyForLiveCheck({ selection: { ref: withWholeModelId(parsed.ref, input.registry) }, ...(input.store !== undefined ? { store: input.store } : {}), registry: input.registry, env: input.env });
  if (key === undefined) {
    input.warn(`--live checks API keys; the credential for ${maskEchoedSpan(name)} (${maskEchoedSpan(resolution.credentialSource)}) is not one.`);
    return 1;
  }
  const keyEnv = chatProviderCatalogEntryForBackend(vendor)?.apiKeyEnv;
  const fix = resolution.credentialSource === "env" && keyEnv !== undefined
    ? `Set ${keyEnv} to a valid key and run again.`
    : `Save a valid key with omega provider add ${vendor} --key-stdin, then check again.`;
  const result = await liveKeyCheck(vendor, key, fix, target);
  if (result.outcome === "active") {
    input.write(maskEchoedSpan(`active  ${name}  ${credential}  (${vendor} accepted the key: GET ${result.url} ${result.status})`));
    return 0;
  }
  input.write(maskEchoedSpan(`${result.outcome === "not-checked" ? "not checked" : result.outcome}  ${name}  ${credential}`));
  input.write(maskEchoedSpan(result.line));
  return 1;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "../environment-variable-name.js";
import { addedProviderCatalogLines, customProviderRefCommand } from "./custom-provider-refs.js";
import { keyUnlessStored, misplacedApiKey } from "../auth/pasted-api-key.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { requirePermittedModel, requirePermittedProvider } from "../model-policy.js";
import { builtInHeaderLines, recordedNotSent } from "./custom-provider-check.js";
import { localOnlyCheckRefusal } from "./local-only-check.js";
import { closestProviderNames } from "../provider-name-refusal.js";
import { withWholeModelId } from "./typed-model-id.js";
import { customProvidersListJson, customProvidersListLines, isProvidersRegistryInvocation, providersRegistryCommand } from "../models-registry-command.js";
import { apiKeyRefusalNotice, incompleteApiKeyNotice } from "../chat/auth-actions.js"; import { pastedApiKey } from "../auth/pasted-api-key.js";

/** The commands on a provider the person added: `add --openai-compatible …`, `discover`, `remove`, and `check`, `capabilities`, `catalog` of one. */
async function customProviderCommand(args: readonly string[], io: ProvidersCommandIo, registry: ModelRegistry): Promise<number | undefined> {
  const registryIo = { stdout: io.stdout, ...(io.stderr !== undefined ? { stderr: io.stderr } : {}), ...(io.env !== undefined ? { env: io.env } : {}), ...(io.store !== undefined ? { store: io.store } : {}), ...(io.readStdin !== undefined ? { readStdin: io.readStdin } : {}) };
  return isProvidersRegistryInvocation(args, registryIo) ? await providersRegistryCommand(args, registryIo) : await customProviderRefCommand(args, { ...registryIo, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), registry });
}

/** `{ custom: [...] }` for `omega providers list --json` when models.json defines providers; `{}` otherwise (the shape is unchanged). */
function customProvidersJsonField(env: Readonly<Record<string, string | undefined>>): { readonly custom?: readonly Record<string, unknown>[] } {
  const custom = customProvidersListJson({ env: env as NodeJS.ProcessEnv });
  return custom !== undefined ? { custom } : {};
}

/** The key given with `--key`, `--api-key`, or as a word after the provider (`omega provider add openai sk-...`). */
async function keyArgument(args: readonly string[], isStored: () => Promise<boolean>): Promise<string | undefined> {
  const apiKey = valueAfter(args, "--api-key");
  return valueAfter(args, "--key") ?? (apiKey?.startsWith("-") === true ? undefined : apiKey) ?? (await keyUnlessStored(misplacedApiKey(vendorForBackend(args[1]), args.slice(1), ["--endpoint", "--label"], () => undefined), isStored));
}

/** The refusal without a key, with a command that works in the shells of this system (PowerShell and cmd have no `printf`). */
function noKeySupplied(providerId: string): string {
  return process.platform === "win32"
    ? `No key supplied. In a terminal run: omega login ${providerId}. In a script, pipe it in to: omega provider add ${providerId} --key-stdin`
    : `No key supplied. In a terminal run: omega login ${providerId}. In a script, pipe it in: printf %s "$KEY" | omega provider add ${providerId} --key-stdin`;
}

/** What was meant by a word that is no subcommand: a provider's name, or the word another tool uses. */
function subcommandHint(sub: string, name: string | undefined, registry: ModelRegistry): string {
  const named = registry.provider(sub)?.id ?? (name === undefined ? undefined : registry.provider(name)?.id);
  if (registry.provider(sub) !== undefined || ["login", "set", "connect", "new", "create", "key"].includes(sub)) {
    return ` To save a key run: omega login ${named ?? "openai"}`;
  }
  if (["use", "select", "switch"].includes(sub)) return ` To chat with a provider run: omega chat --backend ${named ?? "openai"}`;
  if (["ls", "show", "status", "--list"].includes(sub)) return " To see your accounts run: omega provider list";
  if (["del", "delete"].includes(sub)) return " To remove a saved key run: omega provider remove <accountId> (omega provider list shows the ids)";
  if (["test", "verify"].includes(sub)) return exampleReference(name ?? "openai", registry, "check");
  return "";
}

/** ` For example: omega provider check openai/gpt-4o`, with the default model of the provider `raw` names; else "". */
function exampleReference(raw: string, registry: ModelRegistry, command: "check" | "capabilities"): string {
  const provider = registry.provider(raw);
  const model = provider === undefined ? undefined : registry.listEndpoints(provider.id)[0]?.defaultModel;
  return provider === undefined || model === undefined ? "" : ` For example: omega provider ${command} ${provider.id}/${model}`;
}

/** When `name` is a provider and not an account: the command for the first account that can be changed here; else "". */
async function accountsHint(input: { readonly store: OmegaProviderStore }, name: string, command: (accountId: string) => string): Promise<string> {
  const own = (await input.store.accountsFor(name.toLowerCase()).catch(() => [])).filter((account) => Object.hasOwn(account, "provenance") && account.provenance !== "connect-v1");
  return own.length === 0 ? "" : ` ${own.length === 1 ? "Your account there" : "Your accounts there"}: ${own.map((account) => account.id).join(", ")}. Run: ${command(own[0]!.id)}`;
}
import { accountStore, defaultNotUsed, noteAccountHome, noteSavedProfileHome } from "../chat/key-stores.js"; // appended so no line above moves
import { regExpTest } from "../own-fields.js";
import { type KeysBefore, keysBeforeAccount, keysBeforeAdvice, keysBeforeText, neverUsed, signInNotUsedText } from "./keys-before-accounts.js";

type KeysBeforeOf = (account: ProviderAccount) => Promise<KeysBefore>;
