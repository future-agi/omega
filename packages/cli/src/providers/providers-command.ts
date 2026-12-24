/**
 * `omega providers` — the user-facing surface of the credential plane and the registry.
 *
 *   omega providers list                       every configured account (NEVER a secret)
 *   omega providers catalog [<provider>]       every provider/endpoint/model Omega can route to
 *   omega providers add <provider> --key-stdin add an account
 *   omega providers remove <accountId>
 *   omega providers default <provider> <accountId>
 *   omega providers capabilities <ref>         what a route can do, and WHY we believe it
 *   omega providers check <ref> [--live]       the key a route binds (sends nothing; --live asks the vendor)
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
import { OmegaProviderStore } from "./provider-store.js";
import { describeAccount, type ProviderSecretMaterial } from "./account.js";
import { boundApiKeyForLiveCheck, resolveModelSelection } from "./resolve-selection.js";
import { isLiveCheckRoute, liveCheckCustomModelsUrl, liveCheckHostMismatch, liveKeyCheck, type LiveCheckVendor } from "./live-key-check.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog.js";
import { catalogBackedRegistry } from "./catalog-registry.js";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../connect/backend.js";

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
  /** A person sits at the terminal: `add` without a key asks for it with hidden input. Otherwise it never waits. */
  readonly isTty?: boolean;
  /** Injected for tests; defaults to the hidden prompt of `omega login`. */
  readonly prompt?: (question: string) => Promise<string | number>;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

/** The hidden prompt of `omega login`; the exit code when the person presses Ctrl-C (130) or closes the input (1). */
async function askHidden(question: string): Promise<string | number> {
  const { readLine, closeInteractivePrompt, PromptInterruptedError } = await import("../auth-command.js");
  try {
    return await readLine(question, { masked: true });
  } catch (error) {
    if (error instanceof PromptInterruptedError) return error.signal === "SIGINT" ? 130 : 1;
    throw error;
  } finally {
    closeInteractivePrompt();
  }
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY === true) {
    // Nothing is piped in: without a word, a person sees a command that hangs.
    process.stderr.write(`Waiting for the key: paste it, press Enter, then ${process.platform === "win32" ? "Ctrl+Z and Enter" : "Ctrl+D"}.\n`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const PROVIDERS_USAGE = [
  "omega provider <list|catalog|add|remove|default|capabilities|check>",
  "",
  "  list          show configured provider accounts",
  "  catalog       show the known provider/model catalog",
  "  add           add a provider account (add --openai-compatible <base-url> [--auth-env NAME] [--discover]: a custom endpoint)",
  "  remove        remove a provider account, or a custom provider by id (alias: rm)",
  "  default       set the default provider account",
  "  capabilities  show a provider's resolved capabilities (alias: caps)",
  "  check         resolve a model reference to its key (add --live to check the key with the vendor)",
  "",
  "  (`omega providers` is the same command. discover <id> lists a custom provider's /models into ~/.omega/models.json.)",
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
  const store = io.store ?? new OmegaProviderStore({ env });
  // The catalog is layered in wherever it is available; without it every model capability resolves
  // `unknown`, which is safe but uninformative. Offline-first: a missing cache is not an error.
  const registry =
    io.registry ??
    (await catalogBackedRegistry({ env, ...(io.cacheDir !== undefined ? { cacheDir: io.cacheDir } : {}) }))
      .registry;
  const sub = args[0] ?? "list"; const custom = await customProviderCommand(args, io); if (custom !== undefined) return custom; // add --openai-compatible · discover · remove <custom id>

  // `--help` is a help request, not an unknown subcommand: render the inventory and exit 0.
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    write(PROVIDERS_USAGE);
    return 0;
  }

  switch (sub) {
    case "list":
      return await listAccounts({ args, store, env, write, json: args.includes("--json") });
    case "catalog":
      return catalog({ args, registry, write, json: args.includes("--json") });
    case "add":
      return await addAccount({ args, store, registry, write, warn, io });
    case "remove":
    case "rm":
      return await removeAccount({ args, store, write, warn });
    case "default":
      return await setDefault({ args, store, write, warn });
    case "capabilities":
    case "caps":
      return capabilities({ args, registry, write, warn, json: args.includes("--json") });
    case "check":
      return await check({ args, store, registry, env, write, warn });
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
  if (view.accounts.length > 0) {
    input.write(`${view.accounts.length} account(s):`);
    for (const account of view.accounts) {
      const isDefault = view.defaults[account.providerId] === account.id;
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
  input.write(view.accounts.length > 0 ? "* = this provider's default. Keys are never printed." : "Keys are never printed."); for (const line of customProvidersListLines({ env: input.env as NodeJS.ProcessEnv })) input.write(line);
  return 0;
}

function catalog(input: {
  readonly args: readonly string[];
  readonly registry: ModelRegistry;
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
  return 0;
}

async function addAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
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
      raw = (await (input.io.readStdin ?? readAllStdin)()).trim();
    } else if (inline !== undefined) {
      // Not removed — scripts exist — but argv is visible in `ps` and in shell history.
      input.warn(
        "warning: --key puts the credential in process arguments, which are visible to other " +
          "processes and recorded in shell history. Prefer --key-stdin."
      );
      raw = inline.trim();
    } else if (input.io.isTty === true) {
      const answer = await (input.io.prompt ?? askHidden)(`Paste your ${provider.id} API key (input hidden): `);
      if (typeof answer === "number") {
        input.warn("Cancelled; nothing stored.");
        return answer;
      }
      raw = pastedApiKey(answer);
      const vendor = CONNECT_VENDORS.find((id) => id === provider.id);
      const refusal = vendor !== undefined && endpointId === undefined ? incompleteApiKeyNotice(vendor, raw) ?? await apiKeyRefusalNotice(vendor, raw, { env: input.io.env ?? process.env }) : undefined;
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
  return 0;
}

async function removeAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const accountId = input.args[1];
  if (accountId === undefined) {
    input.warn("Usage: omega provider remove <accountId>");
    return 1;
  }
  const account = await input.store.account(accountId);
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
  return 0;
}

async function setDefault(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const [, providerId, accountId] = input.args;
  if (providerId === undefined || accountId === undefined) {
    input.warn(`Usage: omega provider default <provider> <accountId>${providerId === undefined ? "" : await accountsHint(input, providerId, (id) => `omega provider default ${providerId} ${id}`)}`);
    return 1;
  }
  if (!(await input.store.setDefault(providerId, accountId))) {
    input.warn(`"${maskEchoedSpan(accountId)}" is not an account for provider "${maskEchoedSpan(providerId)}".`);
    return 1;
  }
  input.write(`${providerId} now defaults to ${accountId}.`);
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
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const raw = input.args.slice(1).find((arg) => !arg.startsWith("--"));
  const live = input.args.includes("--live");
  if (raw === undefined) {
    input.warn("Usage: omega provider check <provider>/<endpoint>/<model> [--live]");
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
  const resolution = await resolveModelSelection({
    selection: { ref: withWholeModelId(parsed.ref, input.registry) },
    store: input.store,
    registry: input.registry,
    env: input.env
  });
  if (!resolution.ok) {
    input.warn(`${maskEchoedSpan(resolution.code)}: ${maskEchoedSpan(resolution.message)}`);
    return 1;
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
  const key = await boundApiKeyForLiveCheck({ selection: { ref: withWholeModelId(parsed.ref, input.registry) }, store: input.store, registry: input.registry, env: input.env });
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
import { keyUnlessStored, misplacedApiKey } from "../auth/pasted-api-key.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { closestProviderNames } from "../provider-name-refusal.js";
import { withWholeModelId } from "./typed-model-id.js";
import { customProvidersListJson, customProvidersListLines, isProvidersRegistryInvocation, providersRegistryCommand } from "../models-registry-command.js";
import { apiKeyRefusalNotice, incompleteApiKeyNotice } from "../chat/auth-actions.js"; import { pastedApiKey } from "../auth/pasted-api-key.js";

/** `omega providers add --openai-compatible …`, `discover <id>` and `remove <custom id>`: the model registry overlay's providers. */
async function customProviderCommand(args: readonly string[], io: ProvidersCommandIo): Promise<number | undefined> {
  const registryIo = { stdout: io.stdout, ...(io.stderr !== undefined ? { stderr: io.stderr } : {}), ...(io.env !== undefined ? { env: io.env } : {}), ...(io.store !== undefined ? { store: io.store } : {}), ...(io.readStdin !== undefined ? { readStdin: io.readStdin } : {}) };
  return isProvidersRegistryInvocation(args, registryIo) ? await providersRegistryCommand(args, registryIo) : undefined;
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
    ? `No key supplied. In a terminal run: omega login ${providerId}. In a script: omega provider add ${providerId} --key "your key"`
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
