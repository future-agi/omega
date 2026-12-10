// Models that run on this machine and never bill a provider: one concern, pure. A model the project's own code answers
// here, sending no request to any provider, bills nothing; Studio still prices its calls only from a price you set
// (with none they are unpriced, no-price). Which models those are is read from what each provider says about itself, never from its id's
// spelling (`support-function-deterministic` and `openai:gpt-x` are only names):
//   - a provider built for a provider's route (core's `route`: provider, endpoint, model) calls that provider: never;
//   - a provider that says it is billed (`billing: "paid"`) is billed: never;
//   - core's test doubles (`functionModel` and `scriptedModel` from @omega/core/testing: each keeps the requests it was
//     sent in `requests` and counts them in `calls`) answer from the project's own code: yes;
//   - a provider that says it is not billed (`billing: "free"`, as core's offline `echo` does) and names no route: yes.
// Any other provider (one of the project's own that says nothing of its billing) is not assumed free: its calls keep `$—`.
//
// The worker, where the entry's providers are, marks such a call as it records it (calls/model-calls.ts, given
// `studioProviderLookup` of the entry); the server prices it as it records it (priced-event.ts): a price you set for the
// model prices it (you are simulating what it would cost), and with none the call is unpriced and carries no rates, since
// no price was used. The mark never leaves Studio's own event path: the server takes it off before anything is stored,
// streamed or shown, so every recorded call keeps the protocol's shape.

import type { ModelProvider } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";

/** The provider an entry's agents name by a model id, as the entry's app registered it; undefined when it has none. */
export type StudioProviderLookup = (model: string) => ModelProvider | undefined;

/** The mark a call the worker recorded carries until the server prices it (never stored, streamed or shown). */
const RUNS_HERE = "studioRunsOnThisMachine";

/** Whether a provider runs on this machine and never bills a provider, from what it says about itself (see above). */
export function runsOnThisMachine(provider: ModelProvider | undefined): boolean {
  if (typeof provider !== "object" || provider === null) return false;
  try {
    if (provider.route !== undefined || provider.billing === "paid") return false;
    if (provider.billing === "free") return true;
    const fields = provider as unknown as { readonly requests?: unknown; readonly calls?: unknown };
    return Array.isArray(fields.requests) && typeof fields.calls === "number";
  } catch {
    return false; // A provider that cannot say what it is is not assumed free.
  }
}

type Registry = { readonly has?: (id: string) => boolean; readonly get?: (id: string) => ModelProvider };

/**
 * The providers of an entry, where its code runs: the app's own registry, else its runtime's (an agent entry's app is
 * Studio's chat view of the module's app, which carries the module's runtime), else the bare runner's runtime. The same
 * places Try this call looks (call-try/try-model.ts).
 */
export function studioProviderLookup(
  fixture: { readonly app?: unknown; readonly runnerOptions?: { readonly runtime?: unknown } | undefined } | undefined
): StudioProviderLookup {
  const app = fixture?.app as { readonly providers?: Registry; readonly runtime?: { readonly providers?: Registry } } | undefined;
  const runner = fixture?.runnerOptions?.runtime as { readonly providers?: Registry } | undefined;
  const registries = [app?.providers, app?.runtime?.providers, runner?.providers];
  return (model) => {
    for (const registry of registries) {
      try {
        if (typeof registry?.has === "function" && typeof registry.get === "function" && registry.has(model)) return registry.get(model);
      } catch { /* a registry that cannot be read names no provider */ }
    }
    return undefined;
  };
}

/** The call, marked as one whose model runs on this machine (the server prices it, priced-event.ts). */
export function markedRunsOnThisMachine(call: StudioModelCall): StudioModelCall {
  return { ...call, [RUNS_HERE]: true } as StudioModelCall;
}

/** The call without its mark, and whether it had it. */
export function takeRunsOnThisMachine(call: StudioModelCall): { readonly call: StudioModelCall; readonly runsHere: boolean } {
  if (!Object.hasOwn(call, RUNS_HERE)) return { call, runsHere: false };
  const { [RUNS_HERE]: mark, ...rest } = call as StudioModelCall & { readonly [RUNS_HERE]?: unknown };
  return { call: rest as StudioModelCall, runsHere: mark === true };
}
