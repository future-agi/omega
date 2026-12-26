// Keys given for one session (owner decision OD-2, default a): one concern. A key is kept in this process's memory
// only: it is set as its provider's session variable in omega dev's environment (so a worker started later has it
// from birth), sent to the worker running now (`apply`, over its IPC channel, never a file), and its value is handed
// to the server's redactor so no response or stream can carry it. Nothing here writes a file or a log. Forgetting a
// key puts the variable back as it was before the session set it. When omega dev stops, the keys are gone.
// The one key (one-key.ts) is one of these keys while Core's route is on (CORE_ONE_KEY_ROUTE_AVAILABLE, on by default;
// `oneKeyRoute: false` switches it off for a test): then the Future AGI provider is listed after the vendors, given and forgotten like any
// key, and a futureagi:<catalogue-id> model is ready through it only when the gateway listed that exact id for the
// key (the list its check returned, or one read once for a key found in the environment). No vendor's setup line or
// readiness changes for it. Whatever the switch, a one key found in the environment is handed to the redactor too.

import type { StudioProviderStatus } from "@omega/studio-protocol";
import { hostRelayEnvironment } from "../boundary/host-launch-environment.js";
import { checkStudioKey, type StudioKeyCheckOptions } from "./key-check.js";
import {
  CORE_ONE_KEY_ROUTE_AVAILABLE, ONE_KEY_MESSAGES, ONE_KEY_PROVIDER, ONE_KEY_PROVIDER_ID, ONE_KEY_SAYS, isOneKeyShape, oneKeyCatalogueId, oneKeyGatewayUrl, oneKeySecretValues, oneKeySetValue, resolveOneKeyGateway
} from "./one-key.js";
import {
  credentialVariables, environmentReady, publicProvider, setupCommandFor, STUDIO_PROVIDERS, type StudioProviderDefinition
} from "./providers.js";
import { withProjectKeys } from "./project-keys.js";

/** Sends variable changes to the worker running the project's code now (null removes one). */
/** `options.sessionKeys` is true for every write a session key give or forget makes: only those may name AGENTCC_API_KEY or OMEGA_VERTEX_CREDS. */
export type StudioSessionEnvSink = (values: Readonly<Record<string, string | null>>, options?: { readonly sessionKeys?: boolean }) => Promise<void> | void;

interface Given { readonly variable: string; readonly before: string | undefined; readonly secret: boolean }

/** The catalogue the gateway listed for one value of the one key: ids undefined until read, and when it could not be. */
interface OneKeyCatalogue { readonly value: string; ids: readonly string[] | undefined; why: string | undefined; loading: Promise<void> | undefined }

export interface StudioSessionKeysOptions {
  /** The environment runs read: omega dev's own (the default); a test passes its own object. */
  readonly env?: NodeJS.ProcessEnv;
  /** Sends changes to the worker running now, when the project's code runs in one. */
  readonly apply?: StudioSessionEnvSink;
  /** How a key is checked before it is kept (a test passes a fetch that never leaves the machine). */
  readonly check?: StudioKeyCheckOptions;
  /** Whether Core routes through the one key: CORE_ONE_KEY_ROUTE_AVAILABLE when absent (a test passes true or false). */
  readonly oneKeyRoute?: boolean;
}

/**
 * Which model providers have a credential, read from an environment by variable name (never a value), and the keys
 * given for one session (omega dev only). omega serve passes the environment its worker runs with.
 */
export class StudioSessionKeys {
  private readonly given = new Map<string, Given>();
  private readonly secretListeners = new Set<(values: readonly string[]) => void>();
  private readonly secrets = new Set<string>();

  private readonly env: NodeJS.ProcessEnv;
  /** The one key the environment held when omega dev started: redacted, but not a key given this session. */
  private readonly environmentSecrets: readonly string[];
  private apply: StudioSessionEnvSink | undefined;
  private catalogue: OneKeyCatalogue | undefined;
  readonly check: StudioKeyCheckOptions;
  /** Whether the one key is a provider here at all (one-key.ts). */
  readonly oneKeyRoute: boolean;

  constructor(options: StudioSessionKeysOptions = {}) {
    this.env = options.env ?? process.env;
    this.apply = options.apply;
    this.check = { ...options.check, ...(options.check?.env !== undefined ? {} : options.env === undefined ? {} : { env: this.env }) };
    this.oneKeyRoute = options.oneKeyRoute ?? CORE_ONE_KEY_ROUTE_AVAILABLE;
    this.environmentSecrets = oneKeySecretValues(this.env);
  }

  /** Sets the sink once the worker host is known (the server is built before it is wired). */
  sendTo(apply: StudioSessionEnvSink | undefined): void { this.apply = apply; }

  /**
   * Keeps `key` for `provider` and applies it to runs. Its value goes to the redactor before anything else sees it.
   * For the one key, `catalogue` is what its check listed (none when the check could not read one).
   */
  async give(provider: StudioProviderDefinition, key: string, catalogue?: readonly string[], why?: string): Promise<string> {
    const secret = provider.credential === "api-key";
    if (secret) this.learn(key);
    const earlier = this.given.get(provider.id);
    const variable = provider.sessionVariable;
    this.given.set(provider.id, { variable, before: earlier === undefined ? this.env[variable] : earlier.before, secret });
    this.env[variable] = key;
    if (provider.id === ONE_KEY_PROVIDER_ID) this.catalogue = { value: key.trim(), ids: catalogue, why, loading: undefined };
    await this.apply?.({ [variable]: key }, { sessionKeys: true });
    return variable;
  }

  /** Forgets the provider's session key (nothing to forget is fine) and restores its variable. */
  async forget(provider: StudioProviderDefinition): Promise<void> {
    const given = this.given.get(provider.id);
    if (given === undefined) return;
    this.given.delete(provider.id);
    if (provider.id === ONE_KEY_PROVIDER_ID) this.catalogue = undefined;
    if (given.before === undefined) delete this.env[given.variable];
    else this.env[given.variable] = given.before;
    // The value that comes back is not one of this session's keys, and only this side can tell.
    const back = { sessionKeys: true, forgotten: true };
    await this.apply?.({ [given.variable]: given.before ?? null }, back);
  }

  has(providerId: string): boolean { return this.given.has(providerId); }

  /**
   * Whether the provider has a credential runs can use (for `model`, when one is named): a session key, or its
   * environment variables (as core reads them). The one key's provider is ready only for a model whose exact
   * catalogue id the gateway listed for the key held now.
   */
  ready(provider: StudioProviderDefinition, model?: string): boolean {
    if (provider.id === ONE_KEY_PROVIDER_ID) return this.oneKeyServes(model);
    return this.given.has(provider.id) || environmentReady(provider, this.environmentOf());
  }

  /**
   * Whether the provider has a credential by name only: a session key, or its environment variables as core reads
   * them (for the one key, a gateway key going to a URL Studio takes), without reading the gateway's catalogue.
   */
  heldByName(provider: StudioProviderDefinition): boolean {
    return this.given.has(provider.id) || this.environmentHolds(provider, this.environmentOf());
  }

  /** The setup line for the provider, for the environment as it was before this session's keys (providers.ts). */
  setupCommand(provider: StudioProviderDefinition): string { return setupCommandFor(provider, this.environmentOf()); }

  /**
   * Every provider with its variables by name (as the environment had them before this session) and the credential's
   * source; while the route is on, the one key's provider after the vendors, from the environment only when its key
   * has a gateway key's shape and goes to a URL Studio sends a key to.
   */
  statuses(): StudioProviderStatus[] {
    const env = this.environmentOf();
    const listed: readonly StudioProviderDefinition[] = this.oneKeyRoute ? [...STUDIO_PROVIDERS, ONE_KEY_PROVIDER] : STUDIO_PROVIDERS;
    return listed.map((provider) => ({
      ...publicProvider(provider), prefixes: [...provider.prefixes], variables: credentialVariables(provider, env),
      source: this.given.has(provider.id) ? "session" : this.environmentHolds(provider, env) ? "environment" : null
    }));
  }

  /**
   * Reads the gateway's catalogue for the one key held now, once per key value (a key given this session came with
   * the list its check read). A list that cannot be read leaves the key's models not ready (it fails closed) and is
   * not asked for again until the key changes or is pasted again. oneKeyNotReadyReason tells the person that exact
   * recovery action; giving even the same value checks it afresh. There is no automatic or spending-call retry.
   */
  async loadOneKeyCatalogue(): Promise<void> {
    const value = oneKeySetValue(this.env);
    if (!this.oneKeyRoute || value === undefined || !resolveOneKeyGateway(this.env).configured) return;
    const known = this.catalogue;
    if (known !== undefined && known.value === value) {
      await known.loading;
      return;
    }
    const entry: OneKeyCatalogue = { value, ids: undefined, why: undefined, loading: undefined };
    this.catalogue = entry;
    entry.loading = checkStudioKey(ONE_KEY_PROVIDER, value, this.check).then((check) => {
      if (check.outcome === "ok") entry.ids = check.catalogue;
      else entry.why = check.why;
    }, () => undefined);
    await entry.loading;
  }

  /** A value-free explanation for an already-set one key, never an instruction to export it again. */
  oneKeyNotReadyReason(model: string): string | undefined {
    if (!this.oneKeyRoute) return undefined;
    const id = oneKeyCatalogueId(model);
    const value = oneKeySetValue(this.env);
    if (id === undefined || value === undefined) return undefined;
    if (!isOneKeyShape(value)) return ONE_KEY_MESSAGES.ONE_KEY_NOT_A_GATEWAY_KEY;
    if (oneKeyGatewayUrl(this.env === process.env ? hostRelayEnvironment(this.env) : this.env) === undefined) return ONE_KEY_SAYS.badUrl;
    const known = this.catalogue?.value === value ? this.catalogue : undefined;
    if (known?.ids !== undefined) return known.ids.includes(id) ? undefined : ONE_KEY_MESSAGES.ONE_KEY_MODEL_NOT_IN_CATALOGUE;
    const detail = known?.why === undefined ? "" : ` ${known.why}`;
    return `${ONE_KEY_MESSAGES.ONE_KEY_CATALOGUE_UNAVAILABLE}${detail} Paste the key again to re-check its model catalogue.`;
  }

  /** Every secret value given this session (redactors are told each new one at once). */
  secretValues(): string[] { return [...this.secrets]; }

  /**
   * Called with every secret value given this session, and the one key the environment held, whenever one is added.
   * Returns the unsubscribe.
   */
  onSecretValues(listener: (values: readonly string[]) => void): () => void {
    this.secretListeners.add(listener);
    const known = this.redacted();
    if (known.length > 0) listener(known);
    return () => { this.secretListeners.delete(listener); };
  }

  private learn(value: string): void {
    if (this.secrets.has(value)) return;
    this.secrets.add(value);
    const all = this.redacted();
    for (const listener of this.secretListeners) listener(all);
  }

  /** What redactors must know: the one key the environment held at the start, and every secret given since. */
  private redacted(): string[] { return [...new Set([...this.environmentSecrets, ...this.secrets])]; }

  /** Whether `model` is ready through the one key: the route is on and the gateway listed its exact id for the key held now. */
  private oneKeyServes(model: string | undefined): boolean {
    if (!this.oneKeyRoute || model === undefined) return false;
    const id = oneKeyCatalogueId(model);
    const value = oneKeySetValue(this.env);
    if (id === undefined || value === undefined || !resolveOneKeyGateway(this.env).configured) return false;
    const catalogue = this.catalogue;
    return catalogue !== undefined && catalogue.value === value && catalogue.ids !== undefined && catalogue.ids.includes(id);
  }

  /** Whether `env` holds a credential for the provider: as core reads it, or, for the one key, a gateway key going to a URL Studio takes. */
  private environmentHolds(provider: StudioProviderDefinition, env: Readonly<Record<string, string | undefined>>): boolean {
    return provider.id === ONE_KEY_PROVIDER_ID ? resolveOneKeyGateway(env).configured : environmentReady(provider, env);
  }

  /** The environment as it was before this session's keys, with what the project's own env gives: what `variables` and `environment` readiness describe. */
  private environmentOf(): Readonly<Record<string, string | undefined>> {
    if (this.given.size === 0) return withProjectKeys(this, this.env);
    const view: Record<string, string | undefined> = { ...this.env };
    for (const given of this.given.values()) {
      if (given.before === undefined) delete view[given.variable]; else view[given.variable] = given.before;
    }
    return withProjectKeys(this, view);
  }
}
