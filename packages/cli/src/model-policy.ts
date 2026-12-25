/**
 * The one check every model choice passes before the CLI builds a provider that can send a request.
 *
 * The rules and the refusal's words live in `chat/managed-settings.ts`. This module says which model and provider a
 * choice names, and turns a refusal into a usage error (exit code 2). `model-policy-entry-points.test.ts` reads the
 * source for every place that builds a provider, and fails for one that neither asks here nor gives a reason not to.
 */
import type { ModelProvider } from "@omega/core";
import { loadManagedSettings, managedModelRefusal } from "./chat/managed-settings.js";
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
 * runs on; without one, a `vendor:model` id names its own. `typed` is the name it was chosen by, when that differs. The
 * echo model sends nothing, so no policy refuses it.
 * Where the settings could not be read, it names the file and the error, as `omega chat` does.
 */
export function modelRefusal(
  env: PolicyEnv,
  model: string,
  provider?: string,
  typed?: string,
): string | undefined {
  const named = provider ?? /^\s*([^/:\s]+):/u.exec(model)?.[1];
  if ((named ?? model).trim().toLowerCase() === "echo") return undefined;
  const refusal = managedModelRefusal(env as NodeJS.ProcessEnv, model, named, undefined, typed);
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
  const provider = asked.backend ?? resolved.impliedBackend ?? route?.providerId;
  const sent =
    resolved.model ??
    asked.model ??
    route?.modelId ??
    resolved.provider.requestModel ??
    resolved.provider.id;
  return modelRefusal(env, sent, provider, asked.model);
}

/**
 * The check `omega acp` makes at each prompt, so a rule that changes applies while it runs. An id that names its vendor
 * (`openai:gpt-5`) is judged as `omega run` judges it, and also by the model and vendor its provider says it requests.
 */
export function servedModelRefusal(
  env: PolicyEnv,
): (served: Pick<ModelProvider, "id" | "requestModel" | "route">) => string | undefined {
  const judge = (model: string, provider = /^\s*([^/:\s]+):/u.exec(model)?.[1]) =>
    managedModelRefusal(env as NodeJS.ProcessEnv, model, provider);
  return ({ id, requestModel, route }) => {
    const sent = route?.modelId ?? requestModel;
    const vendor = /^\s*([^/:\s]+):/u.exec(id)?.[1];
    // `omega acp` gives the endpoint in OMEGA_MODEL_BASE_URL this name; a rule calls it the gateway.
    if (vendor === "omega-acp") return judge(sent ?? id, "gateway");
    // Omega's own echo model sends nothing.
    if (sent === undefined) return id === "echo" ? undefined : judge(id);
    if (vendor === undefined) return judge(sent, route?.providerId);
    return judge(id) ?? judge(sent, route?.providerId ?? vendor);
  };
}

/** Whether a managed model policy is in force. Then a run that would leave its model unnamed has to name one. */
export function modelPolicyInForce(env: PolicyEnv): boolean {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv);
  return managed.failClosed || managed.settings.models !== undefined;
}
