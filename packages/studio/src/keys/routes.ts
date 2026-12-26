// `/studio/v1` model keys: the providers Studio detects (`GET /model-keys`), a key given for the session
// (`POST /model-keys`, checked with one cheap provider call first), forgetting it (`DELETE /model-keys/{provider}`),
// and an entry's model need (`GET /entries/{entryId}/model-need`). A key travels only in the POST body over the
// authenticated loopback API: it is never part of a response, an error, a log line or a file (session-keys.ts).
// While Core's one-key route is there (one-key.ts), the one key is given, checked and forgotten here under its own
// provider id, its check's catalogue is kept with it, and a model need first reads the catalogue of a one key found in
// the environment; while it is not, that provider id is unknown here, as before.

import { studioConfiguredModels } from "../models/configured.js";
import {
  parseStudioModelKeyRequest, StudioProtocolError, type StudioModelKeyResult, type StudioModelKeys, type StudioModels
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { envFileSetup } from "./env-file.js";
import { entryFromRoute } from "../routes/entry-lookup.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { checkStudioKey, ownKeyAddress } from "./key-check.js";
import { langGraphAddressOf } from "./langgraph-address.js";
import { modelNeedOf } from "./model-need.js";
import { studioModelLeg } from "./model-leg.js";
import { CORE_ONE_KEY_ROUTE_AVAILABLE, ONE_KEY_PROVIDER_ID, studioKeyProvider, studioKeyProviderOfModel } from "./one-key.js";
import { publicProvider, type StudioProviderDefinition } from "./providers.js";

function providerOf(id: string, oneKeyRoute: boolean): StudioProviderDefinition {
  const provider = studioKeyProvider(id, oneKeyRoute);
  if (provider === undefined) throw new StudioProtocolError("not_found", `Studio knows no model provider ${JSON.stringify(id)}.`, 404, { provider: id });
  return provider;
}

/** The address of one's own that runs send the provider's key to, for the page to name; omega serve takes no key from the page. */
function ownAddressOf(context: StudioRouteContext, provider: StudioProviderDefinition | undefined): string | undefined {
  return provider === undefined || provider.id === ONE_KEY_PROVIDER_ID || context.state.identity.mode === "serve" ? undefined
    : ownKeyAddress(provider, context.state.calls.keys.check.env);
}

function keys(context: StudioRouteContext): StudioModelKeys {
  const { keys: sessionKeys } = context.state.calls;
  return { providers: sessionKeys.statuses().map((status) => {
    const provider = studioKeyProvider(status.id, sessionKeys.oneKeyRoute), own = ownAddressOf(context, provider);
    return own === undefined ? status : { ...status, keyLabel: publicProvider(provider!, own).keyLabel };
  }) };
}

/** Only execution registrations, in studioProviderLookup order; never prices or credential prefixes. */
function models(context: StudioRouteContext): StudioModels {
  const id = context.url.searchParams.get("entryId") ?? context.state.defaultEntryId;
  if (id !== undefined && !context.state.entries.has(id)) {
    throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(id)}`, 404, { entryId: id });
  }
  const listed = studioConfiguredModels(id === undefined ? undefined : context.state.executions.get(id)?.fixture);
  const keys = context.state.calls.keys as Partial<StudioRouteContext["state"]["calls"]["keys"]> | undefined;
  const env = keys?.check?.env ?? process.env;
  const oneKeyRoute = keys?.oneKeyRoute ?? CORE_ONE_KEY_ROUTE_AVAILABLE;
  return { models: listed.map((model) => {
    const leg = studioModelLeg(model.id, env, oneKeyRoute);
    return leg === undefined ? model : { ...model, leg };
  }) };
}

async function giveKey(context: StudioRouteContext): Promise<void> {
  const request = parseStudioModelKeyRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const sessionKeys = context.state.calls.keys;
  const provider = providerOf(request.provider, sessionKeys.oneKeyRoute);
  // The agents of a langgraph.json send the key where that file says, every other agent where the shell says: no one place to ask.
  const elsewhere = langGraphAddressOf(context.state.project.root, provider);
  const check = elsewhere === undefined ? await checkStudioKey(provider, request.key, sessionKeys.check)
    : { outcome: "unreachable" as const, why: `The project's langgraph.json sends this key somewhere else (${elsewhere}), so Studio did not check it.` };
  if (check.outcome === "invalid") throw new StudioProtocolError("invalid_request", check.why, 400, { field: "key", provider: provider.id });
  // 422, never 401: a 401 means this API's own token is missing or wrong, and the page reconnects on one.
  if (check.outcome === "refused") throw new StudioProtocolError("key_refused", check.why, 422, { provider: provider.id });
  const variable = await sessionKeys.give(provider, request.key, check.outcome === "ok" ? check.catalogue : undefined,
    check.outcome === "unreachable" ? check.why : undefined);
  if (check.outcome === "unreachable") {
    const kept = provider.id === ONE_KEY_PROVIDER_ID
      ? "Your key is kept for this session. Paste it again after resolving this to re-check its model catalogue."
      : "Your key is kept for this session; runs will try it.";
    throw new StudioProtocolError("provider_unreachable", `${check.why} ${kept}`, 503,
      { provider: provider.id, variable });
  }
  const body: StudioModelKeyResult = { provider: provider.id, kept: true, checked: true, variable };
  context.reply.json(200, body);
}

export const keyRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/models", group: "api", operationId: "getModels", handle: (context) => context.reply.json(200, models(context)) },
  { method: "GET", path: "/studio/v1/model-keys", group: "api", operationId: "getModelKeys", handle: (context) => context.reply.json(200, keys(context)) },
  { method: "POST", path: "/studio/v1/model-keys", group: "api", operationId: "setModelKey", handle: giveKey },
  {
    method: "DELETE", path: "/studio/v1/model-keys/{provider}", group: "api", operationId: "forgetModelKey",
    handle: async (context) => {
          const provider = providerOf(decodePathSegment(context.params.provider ?? "", "provider"), context.state.calls.keys.oneKeyRoute);
      await context.state.calls.keys.forget(provider);
      context.reply.json(200, keys(context));
    }
  },
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/model-need", group: "api", operationId: "getEntryModelNeed",
    handle: async (context) => {
      const sessionKeys = context.state.calls.keys;
      const entry = entryFromRoute(context);
      // Under omega serve the need is read from variable names only: the deployment's gateway key is never sent to
      // the gateway to read its catalogue (a read must not make a credentialed outbound call), so a one-key model
      // counts as ready when the key is set and goes to a gateway URL Studio takes. The page treats the answer as
      // advisory there.
      const namesOnly = context.state.identity.mode === "serve";
      if (!namesOnly) await sessionKeys.loadOneKeyCatalogue();
      const env = sessionKeys.check.env ?? process.env;
      const fallbackProvidersOf = (model: string): readonly string[] => {
        const declared = entry.body?.fallbackModelProviders;
        if (declared !== undefined && Object.hasOwn(declared, model)) return declared[model]!;
        type RegistryLike = { readonly has?: (id: string) => boolean; readonly get?: (id: string) => unknown };
        const app = entry.body?.fixture?.app as { readonly providers?: RegistryLike; readonly runtime?: { readonly providers?: RegistryLike } } | undefined;
        const runner = entry.body?.fixture?.runnerOptions?.runtime as { readonly providers?: RegistryLike } | undefined;
        for (const registry of [app?.providers, app?.runtime?.providers, runner?.providers]) {
          if (typeof registry?.get !== "function") continue;
          let registered: unknown;
          try { registered = registry.has === undefined || registry.has(model) ? registry.get(model) : undefined; } catch { continue; }
          const fallbacks = registered !== null && typeof registered === "object" ? (registered as { studioFallbackProviders?: unknown }).studioFallbackProviders : undefined;
          if (Array.isArray(fallbacks) && fallbacks.every((v): v is string => typeof v === "string" && v !== "")) return fallbacks;
        }
        return [];
      };
      const fallbackReady = (model: string): boolean => {
        const fallbacks = fallbackProvidersOf(model);
        if (fallbacks.length === 0) return false;
        const override = env.OMEGA_SAMPLE_MODEL?.trim() || env.OMEGA_MODEL?.trim();
        if (override) {
          const overrideProvider = studioKeyProviderOfModel(override, sessionKeys.oneKeyRoute);
          if (overrideProvider === undefined) return true;
          return namesOnly ? sessionKeys.heldByName(overrideProvider) : sessionKeys.ready(overrideProvider, override);
        }
        return fallbacks.some((id) => {
          if (id === "futureagi") {
            return Boolean(env.AGENTCC_API_KEY?.trim() || env.FUTUREAGI_API_KEY?.trim() || env.OMEGA_API_KEY?.trim() || sessionKeys.has(ONE_KEY_PROVIDER_ID));
          }
          const candidate = studioKeyProvider(id, sessionKeys.oneKeyRoute);
          return candidate !== undefined && (namesOnly ? sessionKeys.heldByName(candidate) : sessionKeys.ready(candidate));
        });
      };
      context.reply.json(200, modelNeedOf(
        entry, (provider, model) => (namesOnly ? sessionKeys.heldByName(provider) : sessionKeys.ready(provider, model)) || fallbackReady(model),
        (provider) => (namesOnly || context.state.project.source === "workflow" || provider.variables.some((name) => (env[name]?.trim() ?? "") !== "") ? undefined
          : envFileSetup(context.state.project.root, provider.variables)) ?? sessionKeys.setupCommand(provider),
        (model) => studioKeyProviderOfModel(model, sessionKeys.oneKeyRoute),
        (_provider, model) => (namesOnly ? undefined : sessionKeys.oneKeyNotReadyReason(model)),
        (model) => studioModelLeg(model, env, sessionKeys.oneKeyRoute),
        (provider) => ownAddressOf(context, provider)
      ));
    }
  }
];
