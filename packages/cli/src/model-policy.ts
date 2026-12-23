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
  failedClosedRefusal,
  loadManagedSettings,
  managedModelRefusal,
} from "./chat/managed-settings.js";
import { OmegaCliUsageError } from "./cli-strict-flags.js";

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
 * runs on; without one, a `vendor:model` id names its own. The echo model sends nothing, so no policy refuses it.
 */
export function modelRefusal(env: PolicyEnv, model: string, provider?: string): string | undefined {
  const named = provider ?? /^\s*([^/:\s]+):/u.exec(model)?.[1];
  if ((named ?? model).trim().toLowerCase() === "echo") return undefined;
  return managedModelRefusal(env as NodeJS.ProcessEnv, model, named);
}

/** Throws {@link ModelPolicyRefusedError} when the managed policy refuses `model`. */
export function requirePermittedModel(env: PolicyEnv, model: string, provider?: string): void {
  const refusal = modelRefusal(env, model, provider);
  if (refusal !== undefined) throw new ModelPolicyRefusedError(refusal);
}

/** What a resolver returns for a backend: its provider, the model it chose, and the backend it chose when none was named. */
export interface ResolvedModelChoice {
  readonly provider: Pick<ModelProvider, "id" | "requestModel" | "route">;
  readonly model?: string;
  readonly impliedBackend?: string;
}

/**
 * {@link modelRefusal} for a resolved backend. `asked` is what the flags or the saved config named; the resolver's own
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
  return modelRefusal(
    env,
    resolved.model ??
      asked.model ??
      route?.modelId ??
      resolved.provider.requestModel ??
      resolved.provider.id,
    asked.backend ?? resolved.impliedBackend ?? route?.providerId,
  );
}

/**
 * The check a server is given for the models it serves (`omega serve`, `omega dev`, `omega acp`): it reads the policy
 * at each call, so a rule that changes applies while the server runs. An id that names its vendor (`openai:gpt-5`) is
 * judged as `omega run` judges it, and also by the model and vendor its provider says it requests. The words go to the
 * caller of the server, so they never say which settings file cannot be read or what is in it: that goes to the
 * server's own `log`, once until the settings change.
 */
export function servedModelRefusal(
  env: PolicyEnv,
  log: (line: string) => void = (line) => {
    process.stderr.write(`omega: ${line}\n`);
  },
): ((served: Pick<ModelProvider, "id" | "requestModel" | "route">) => string | undefined) & {
  readonly inForce: () => boolean;
} {
  let logged: string | undefined;
  const judge = (model: string, provider = /^\s*([^/:\s]+):/u.exec(model)?.[1]) => {
    const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
    const problem = managed.failClosed
      ? failedClosedRefusal(managed, "Every model of this server")
      : undefined;
    if (problem !== undefined && problem !== logged) log(problem);
    logged = problem;
    const check = checkLoadedModelPolicy(managed, model, provider);
    return check.allowed ? undefined : check.reason;
  };
  const refusal = ({
    id,
    requestModel,
    route,
  }: Pick<ModelProvider, "id" | "requestModel" | "route">) => {
    const sent = route?.modelId ?? requestModel;
    const vendor = /^\s*([^/:\s]+):/u.exec(id)?.[1];
    // `omega acp` gives the endpoint in OMEGA_MODEL_BASE_URL this name; a rule calls it the gateway.
    if (vendor === "omega-acp") return judge(sent ?? id, "gateway");
    // Omega's own echo model sends nothing. A project's `echo:x`, or its `echo` that names a model, can.
    if (sent === undefined) return id === "echo" ? undefined : judge(id);
    if (vendor === undefined) return judge(sent, route?.providerId);
    return judge(id) ?? judge(sent, route?.providerId ?? vendor);
  };
  return Object.assign(refusal, { inForce: () => modelPolicyInForce(env) });
}

/** Whether a managed model policy is in force. Then a run that would leave its model unnamed has to name one. */
export function modelPolicyInForce(env: PolicyEnv): boolean {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  return managed.failClosed || managed.settings.models !== undefined;
}
