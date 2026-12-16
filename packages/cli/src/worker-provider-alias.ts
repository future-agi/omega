import type { ModelProvider } from "@omega/core";
import { withProviderId } from "./cli-model-providers.js";
import { maskEchoedSpan } from "./environment-variable-name.js";

/**
 * `omega worker`'s providers. The runtime looks a claimed run's provider up by its spec's `model`, and a provider built
 * from `--provider <kind> --model <id>` keeps its default id (omega-gateway, omega-anthropic, ...), so a run whose spec
 * names that model failed with "No provider is registered" unless the worker was also given `--provider-id <id>`. With
 * no `--provider-id`, the worker registers the same provider under the `--model` value too. The echo provider answers
 * whatever model it is asked for and ignores `--model`, so it gets no alias: a spec meant for a real model still fails
 * instead of being served by echo.
 */
export function workerProviders(args: readonly string[], provider: ModelProvider): ModelProvider[] {
  const model = flagValue(args, "--model");
  const kind = flagValue(args, "--provider") ?? "echo";
  if (
    kind === "echo" ||
    model === undefined ||
    model.trim() === "" ||
    model === provider.id ||
    flagValue(args, "--provider-id") !== undefined
  ) {
    return [provider];
  }
  return [provider, withProviderId(provider, model).provider];
}

const MISSING_PROVIDER_RE = /No provider is registered for model '([^'\n]+)'/u;

/**
 * One hint per model a drained run failed on for want of a provider: the flags that give it one. Printed under the run
 * list of `omega worker`'s text output; the JSON output is unchanged.
 *
 * A plain model id is served by `--provider <kind> --model <id>` (the alias above; a vendor kind also registers its own
 * `vendor:id`). A `vendor:model` id is not: `--model` would hand the prefix to the vendor and the anthropic and
 * chat-completions kinds never register under it, so it needs `--provider-id <id>`, which every kind but echo reads.
 * Adding `--provider-id` to this worker is offered only when it is not echo, which never reads it.
 */
export function workerMissingProviderHints(
  runs: ReadonlyArray<{ readonly error?: unknown }>,
  providerId: string,
): string[] {
  const models = new Set<string>();
  for (const run of runs) {
    const error = Object.hasOwn(run, "error") && typeof run.error === "string" ? run.error : "";
    const model = MISSING_PROVIDER_RE.exec(error)?.[1];
    if (model !== undefined) models.add(model);
  }
  return [...models].map((model) => {
    const shown = maskEchoedSpan(model);
    const word = /^[A-Za-z0-9._:/@-]+$/u.test(shown) ? shown : JSON.stringify(shown);
    const start = `Hint: no provider serves model '${shown}'. Start omega worker with --provider <kind> ${model.includes(":") ? "--provider-id" : "--model"} ${word}`;
    return providerId === "echo"
      ? `${start}.`
      : `${start}, or add --provider-id ${word} to serve it with this worker's provider.`;
  });
}

/** The value after `flag`, unless it is missing or is the next flag. */
function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}
