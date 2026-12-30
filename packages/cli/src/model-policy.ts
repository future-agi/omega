/**
 * The one check every model choice passes before the CLI builds a provider that can send a request.
 *
 * The rules and the refusal's words live in `chat/managed-settings.ts`. This module says which model and provider a
 * choice names, and turns a refusal into a usage error (exit code 2). `model-policy-entry-points.test.ts` reads the
 * source for every place that builds a provider, and fails for one that neither asks here nor gives a reason not to.
 */
import type { ModelProvider } from "@omega/core";
import {
  checkModelPolicyAt,
  loadManagedSettings,
  managedModelRefusal,
  withoutOrgFlag,
} from "./chat/managed-settings.js";
import { OmegaCliUsageError } from "./cli-strict-flags.js";
import { localOnlyCommandRefusal } from "./local-only.js";
import {
  addedProviderSignInRefusal,
  commandSignInRefusal,
  coreAddress,
  signInRuleRefusal,
  withOwnKey,
  type CommandSignIn,
} from "./sign-in-policy.js";

/** Values as a command holds them: its own copy of the environment, or `process.env`. */
type PolicyEnv = Readonly<Record<string, string | undefined>>;

/** A model the managed policy refuses, as the usage error the CLI prints before it exits 2. */
export class ModelPolicyRefusedError extends OmegaCliUsageError {
  constructor(message: string) {
    super(message);
    this.name = "ModelPolicyRefusedError";
  }
}

/**
 * Why the managed policy refuses `model`, or undefined when it may be used. `provider` is the backend or vendor it
 * runs on; without one, a `vendor:model` id names its own. `typed` is the name it was chosen by, when that differs.
 * `address` is where a command was told to send. The echo model sends nothing, so no policy refuses it.
 * Where the settings could not be read, it names the file and the error, as `omega chat` does.
 */
export function modelRuleRefusal(
  env: PolicyEnv,
  model: string,
  provider?: string,
  typed?: string,
  address?: string,
): string | undefined {
  const named = provider ?? vendorNamedIn(model);
  if ((named ?? model).trim().toLowerCase() === "echo") return undefined;
  const refusal = managedModelRefusal(env as NodeJS.ProcessEnv, model, named, undefined, typed, address ?? coreAddress(env, named));
  if (refusal === undefined) return undefined;
  const { errors, failClosed } = loadManagedSettings(env as NodeJS.ProcessEnv);
  return failClosed && errors.length > 0
    ? `${refusal} ${withoutEndMarks(errors.join("; "))}. Fix or remove the system managed settings file.`
    : refusal;
}

/** `text` without the full stops and white space it ends with. */
function withoutEndMarks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "." || text[end - 1]?.trim() === "")) end -= 1;
  return text.slice(0, end);
}

/** The vendor a `vendor:model` id names. */
function vendorNamedIn(model: string): string | undefined {
  return /^\s*([^/:\s]+):/u.exec(model)?.[1];
}

/**
 * {@link modelRuleRefusal} for a command that builds its provider from a vendor and a key in the environment, and why the
 * managed sign-in rules refuse that vendor or key, or the person's own `OMEGA_LOCAL_ONLY` a model on another computer.
 */
export function modelRefusal(
  env: PolicyEnv,
  model: string,
  provider?: string,
  signIn?: CommandSignIn,
): string | undefined {
  const named = provider ?? vendorNamedIn(model);
  if ((named ?? model).trim().toLowerCase() === "echo") return undefined;
  return (
    modelRuleRefusal(env, model, named, undefined, signIn?.address) ??
    localOnlyCommandRefusal(env, model, provider, {
      address: signIn?.address,
      isSignIn: signIn?.method?.startsWith("oauth") === true,
    }) ??
    commandSignInRefusal(env, named, signIn)
  );
}

/** Throws {@link ModelPolicyRefusedError} when the managed policy refuses `model`, its vendor or how it is signed in. */
export function requirePermittedModel(
  env: PolicyEnv,
  model: string,
  provider?: string,
  signIn?: CommandSignIn,
): void {
  const refusal = modelRefusal(env, model, provider, signIn);
  if (refusal !== undefined) throw new ModelPolicyRefusedError(refusal);
}

/**
 * Why the managed rules do not allow memory recall to send text to `provider`, or undefined when they do. An embedder sends
 * the provider's own key, to `address` when one is set, and never the gateway's one key. Of the rules about models only
 * `models.denylist` counts for its `model`: a list of allowed models names those that answer.
 */
export function embedderRefusal(
  env: PolicyEnv,
  provider: string,
  address?: string,
  model?: string,
): string | undefined {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (managed.failClosed) return ["no provider may be used while the managed settings cannot be read", ...managed.errors].join("; ").replace(/\.$/u, "");
  const { AGENTCC_API_KEY: _oneKey, ...own } = env;
  // An embedder signs in to no organization: a rule about one is met here and asked where the chat signs in.
  const { forceOrgId, allowedOrgIds } = managed.settings.auth ?? {};
  const org = forceOrgId ?? allowedOrgIds?.[0];
  const signIn = commandSignInRefusal({ ...own, ...(org !== undefined ? { OMEGA_ORG_ID: org } : {}) }, provider, { address });
  const { denylist } = managed.settings.models ?? {};
  const denied =
    model === undefined || denylist === undefined
      ? undefined
      : checkModelPolicyAt(
          { models: { denylist } },
          { env: env as NodeJS.ProcessEnv, address },
          model,
          provider,
        );
  return (signIn ?? (denied === undefined || denied.allowed ? undefined : denied.reason))
    ?.replace(/^Blocked by managed settings: /u, "")
    .replace(/\.$/u, "");
}

/**
 * Why the managed settings forbid sending a key of `provider`, or undefined when they allow it: for a command that sends a
 * key and no model request, such as a check of that key or a list of models. Every rule about sign-ins counts, as for a
 * run on it. `address` is where the key goes, when it does not go by the environment; `added` says that the person added
 * `provider`.
 */
export function companyKeyRefusal(
  env: PolicyEnv,
  provider: string,
  { address, added }: { readonly address?: string | undefined; readonly added?: boolean } = {},
): string | undefined {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (managed.failClosed)
    return `Provider "${provider}" is blocked because managed settings failed closed. ${managed.errors.join("; ")}`.trim();
  const refusal =
    added === true
      ? addedProviderSignInRefusal(env, provider, address)
      : commandSignInRefusal(env, provider, { ...withOwnKey(address), oneKey: "none" });
  return refusal === undefined ? undefined : withoutOrgFlag(refusal);
}

/** What a resolver returns for a backend: its provider, the model it chose, and the backend it chose when none was named. */
export interface ResolvedModelChoice {
  readonly provider: Pick<ModelProvider, "id" | "requestModel" | "route">;
  readonly model?: string;
  readonly impliedBackend?: string;
  /** `model` is one Omega chose in place of the saved one, so the saved name is not judged again. */
  readonly savedModelReplaced?: true;
}

/**
 * {@link modelRuleRefusal} for a resolved backend. `asked` is what the flags or the saved config named; the resolver's own
 * model wins over it, because that is the one the provider sends (a shorthand resolved, a default filled in).
 */
export function resolvedModelRefusal(
  env: PolicyEnv,
  resolved: ResolvedModelChoice,
  asked: { readonly backend?: string | undefined; readonly model?: string | undefined } = {},
): string | undefined {
  // The offline echo provider: the one resolution that names no model.
  if (resolved.provider.id === "echo" && resolved.model === undefined) return undefined;
  const route = resolved.provider.route;
  const provider = asked.backend ?? resolved.impliedBackend ?? route?.providerId;
  const sent =
    resolved.model ??
    asked.model ??
    route?.modelId ??
    resolved.provider.requestModel ??
    resolved.provider.id;
  const typed = resolved.savedModelReplaced === true ? undefined : asked.model;
  return modelRuleRefusal(env, sent, provider, typed);
}

/** {@link resolvedModelRefusal} for a backend named on the command line, and why the managed sign-in rules refuse it. */
export function namedBackendRefusal(
  env: PolicyEnv,
  resolved: ResolvedModelChoice,
  asked: { readonly backend?: string | undefined; readonly model?: string | undefined },
): string | undefined {
  return (
    resolvedModelRefusal(env, resolved, asked) ??
    signInRuleRefusal(env, resolved, asked.backend, true)
  );
}

/**
 * A resolved backend, or the managed policy's refusal of its model, its vendor or how it is signed in. `typed` is the name
 * the model was chosen by. `named` is false for a backend that is already in use.
 */
export function permittedBackend<
  T extends
    | {
        readonly ok: true;
        readonly model: string;
        readonly provider: Pick<ModelProvider, "id" | "route">;
      }
    | { readonly ok: false },
>(
  resolution: T,
  env: PolicyEnv,
  backend: string,
  typed?: string,
  named = false,
): T | { readonly ok: false; readonly reason: string } {
  if (!resolution.ok) return resolution;
  const reason =
    managedModelRefusal(env as NodeJS.ProcessEnv, resolution.model, backend, undefined, typed) ??
    signInRuleRefusal(env, resolution, backend, named);
  return reason === undefined ? resolution : { ok: false, reason };
}

/** {@link permittedBackend}'s question about a backend it let in, to ask once more while a chat goes on with it. */
export function backendRulesCheck(
  resolved: { readonly model: string; readonly provider: Pick<ModelProvider, "id" | "route"> },
  env: PolicyEnv,
  backend: string,
  typed?: string,
  named = false,
): () => string | undefined {
  const { model, provider } = resolved;
  return () => {
    const now = permittedBackend(
      { ok: true as const, model, provider },
      env,
      backend,
      typed,
      named,
    );
    return "reason" in now ? now.reason : undefined;
  };
}

/**
 * The check `omega acp` makes at each prompt, so a rule that changes applies while it runs. An id that names its vendor
 * (`openai:gpt-5`) is judged as `omega run` judges it, and also by the model and vendor its provider says it requests.
 */
export function servedModelRefusal(
  env: PolicyEnv,
): (
  served: Pick<ModelProvider, "id" | "requestModel" | "route" | "billingSource">,
) => string | undefined {
  const judge = (
    paid: CommandSignIn["oneKey"],
    model: string,
    provider = /^\s*([^/:\s]+):/u.exec(model)?.[1],
  ) =>
    managedModelRefusal(
      env as NodeJS.ProcessEnv,
      model,
      provider,
      undefined,
      undefined,
      coreAddress(env, provider),
    ) ??
    commandSignInRefusal(env, provider, {
      address: provider === "gateway" ? env["OMEGA_MODEL_BASE_URL"] : undefined,
      oneKey: paid,
    });
  return ({ id, requestModel, route, billingSource }) => {
    // The key may be one this process does not see: from the project's code, or its file with variables.
    const paid = ({ managed: "provider", caller: "none", unknown: undefined } as const)[
      billingSource ?? "unknown"
    ];
    const sent = route?.modelId ?? requestModel;
    const vendor = /^\s*([^/:\s]+):/u.exec(id)?.[1];
    // `omega acp` gives the endpoint in OMEGA_MODEL_BASE_URL this name; a rule calls it the gateway.
    if (vendor === "omega-acp") return judge(paid, sent ?? id, "gateway");
    // Omega's own echo model sends nothing.
    if (sent === undefined) return id === "echo" ? undefined : judge(paid, id);
    if (vendor === undefined) return judge(paid, sent, route?.providerId);
    return judge(paid, id) ?? judge(paid, sent, route?.providerId ?? vendor);
  };
}

/** Whether a managed model policy is in force. Then a run that would leave its model unnamed has to name one. */
export function modelPolicyInForce(env: PolicyEnv): boolean {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  return managed.failClosed || managed.settings.models !== undefined;
}
