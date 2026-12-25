/**
 * The one check every model choice passes before the CLI builds a provider that can send a request.
 *
 * The rules and the refusal's words live in `chat/managed-settings.ts`. This module says which model and provider a
 * choice names, and turns a refusal into a usage error (exit code 2). `model-policy-entry-points.test.ts` reads the
 * source for every place that builds a provider, and fails for one that neither asks here nor gives a reason not to.
 */
import type { ModelProvider } from "@omega/core";
import {
  checkLoadedModelPolicy,
  checkManagedLoginPolicy,
  failedClosedRefusal,
  loadManagedSettings,
  managedModelRefusal,
} from "./chat/managed-settings.js";
import { OmegaCliUsageError } from "./cli-strict-flags.js";
import { commandSignInRefusal, signInRuleRefusal, type CommandSignIn } from "./sign-in-policy.js";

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
 * `added` says that the person added `provider`; without it that is known once this process has connected it. The echo
 * model sends nothing, so no policy refuses it.
 */
export function modelRuleRefusal(
  env: PolicyEnv,
  model: string,
  provider?: string,
  typed?: string,
  added?: boolean,
): string | undefined {
  const named = provider ?? vendorNamedIn(model);
  if ((named ?? model).trim().toLowerCase() === "echo") return undefined;
  return managedModelRefusal(env as NodeJS.ProcessEnv, model, named, undefined, typed, added);
}

/** The vendor a `vendor:model` id names. */
function vendorNamedIn(model: string): string | undefined {
  return /^\s*([^/:\s]+):/u.exec(model)?.[1];
}

/**
 * {@link modelRuleRefusal} for a command that builds its provider from a vendor and a key in the environment, and why the
 * managed sign-in rules refuse that vendor or key.
 */
export function modelRefusal(
  env: PolicyEnv,
  model: string,
  provider?: string,
  signIn?: CommandSignIn,
): string | undefined {
  const named = provider ?? vendorNamedIn(model);
  if ((named ?? model).trim().toLowerCase() === "echo") return undefined;
  return modelRuleRefusal(env, model, named) ?? commandSignInRefusal(env, named, signIn);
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

/** Throws {@link ModelPolicyRefusedError} when the managed policy (`auth.allowedProviders`) does not permit `provider`. */
export function requirePermittedProvider(env: PolicyEnv, provider: string): void {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (managed.failClosed)
    throw new ModelPolicyRefusedError(failedClosedRefusal(managed, `Provider "${provider}"`));
  const allowedProviders = managed.settings.auth?.allowedProviders;
  if (allowedProviders === undefined) return;
  // Only the rule about providers: a check signs nobody in, so the login method and the organization do not count.
  const verdict = checkManagedLoginPolicy({ auth: { allowedProviders } }, { provider });
  if (!verdict.allowed) throw new ModelPolicyRefusedError(verdict.reason);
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
  return modelRuleRefusal(
    env,
    sent,
    provider,
    resolved.savedModelReplaced === true ? undefined : asked.model,
  );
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

/**
 * The check a server is given for the models it serves (`omega serve`, `omega dev`, `omega acp`): it reads the policy
 * at each call, so a rule that changes applies while the server runs. An id that names its vendor (`openai:gpt-5`) is
 * judged as `omega run` judges it, and also by the model and vendor its provider says it requests. The words go to the
 * caller of the server, so they never say which settings file cannot be read or what is wrong in it: that goes to the
 * server's own `log`, once until the settings change. `print` gets a line for each refused model of the project, when it
 * starts and after each reload.
 */
export function servedModelRefusal(
  env: PolicyEnv,
  log: (line: string) => void = (line) => {
    process.stderr.write(`omega: ${line}\n`);
  },
  print?: (line: string) => void,
): ((
  served: Pick<ModelProvider, "id" | "requestModel" | "route" | "billingSource">,
) => string | undefined) & {
  readonly inForce: () => boolean;
  readonly onLoaded?: (reasons: readonly string[]) => void;
} {
  let logged: string | undefined;
  const judge = (
    paid: CommandSignIn["oneKey"],
    model: string,
    provider = /^\s*([^/:\s]+):/u.exec(model)?.[1],
  ) => {
    const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
    const problem = managed.failClosed
      ? failedClosedRefusal(managed, "Every model of this server")
      : undefined;
    if (problem !== undefined && problem !== logged) log(problem);
    logged = problem;
    const check = checkLoadedModelPolicy(managed, model, provider);
    if (!check.allowed) return check.reason;
    return commandSignInRefusal(env, provider, {
      address: provider === "gateway" ? env["OMEGA_MODEL_BASE_URL"] : undefined,
      oneKey: paid,
    });
  };
  const refusal = ({
    id,
    requestModel,
    route,
    billingSource,
  }: Pick<ModelProvider, "id" | "requestModel" | "route" | "billingSource">) => {
    // The key may be one this process does not see: from the project's code, or its file with variables.
    const paid = billingSource === "managed" ? "provider" : undefined;
    const sent = route?.modelId ?? requestModel;
    const vendor = /^\s*([^/:\s]+):/u.exec(id)?.[1];
    // `omega acp` gives the endpoint in OMEGA_MODEL_BASE_URL this name; a rule calls it the gateway.
    if (vendor === "omega-acp") return judge(paid, sent ?? id, "gateway");
    // Omega's own echo model sends nothing. A project's `echo:x`, or its `echo` that names a model, can.
    if (sent === undefined) return id === "echo" ? undefined : judge(paid, id);
    if (vendor === undefined) return judge(paid, sent, route?.providerId);
    return judge(paid, id) ?? judge(paid, sent, route?.providerId ?? vendor);
  };
  const inForce = () =>
    modelPolicyInForce(env) ||
    loadManagedSettings(env as NodeJS.ProcessEnv).settings.auth !== undefined;
  if (print === undefined) return Object.assign(refusal, { inForce });
  const onLoaded = (reasons: readonly string[]) =>
    refusedModelLines(reasons).forEach((line) => print(line));
  return Object.assign(refusal, { inForce, onLoaded });
}

const REFUSED_MODELS_SHOWN = 5;
/** What a server says at its start about models it will refuse: the policy's words, and what follows from them. */
function refusedModelLines(reasons: readonly string[]): readonly string[] {
  const more = reasons.length - REFUSED_MODELS_SHOWN;
  return [
    ...reasons
      .slice(0, REFUSED_MODELS_SHOWN)
      .map((why) => `${why} Runs that use it fail and send nothing.`),
    ...(more > 0 ? [`${more} more model${more === 1 ? " is" : "s are"} refused as well.`] : []),
  ];
}

/** Whether a managed model policy is in force. Then a run that would leave its model unnamed has to name one. */
export function modelPolicyInForce(env: PolicyEnv): boolean {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  return managed.failClosed || managed.settings.models !== undefined;
}
