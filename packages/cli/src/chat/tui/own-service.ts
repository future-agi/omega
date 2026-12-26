/**
 * A service that is in no list, connected by its address and its key: what the person types becomes an address, the service is asked for
 * its models, and only when it answers is anything saved. The same commands save it as `omega providers add` and `omega models add`.
 */
import { pastedApiKey } from "../../auth/pasted-api-key.js";
import {
  baseUrlCharacterProblem,
  baseUrlProblem,
  isLoopbackHost,
  loadModelRegistry,
} from "../../connect/model-registry-overlay.js";
import { ownField } from "../../own-fields.js";
import { providerRefusal } from "../../model-policy.js";
import { modelsAtAddress, providerIdFromBaseUrl } from "../../models-registry-command.js";
import { loadCustomProviders } from "../custom-providers.js";
import { runModelRegistryArgv } from "./model-registry-slash.js";
import { bestModel } from "./model-order.js";

export interface OwnServiceHost {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
}

export type Address =
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly why: string };

const EXAMPLE = "for example https://api.example.com/v1";

/** The address that is meant: `localhost:8000/v1/` and a whole request address, as many pages show it, are understood. */
export function readAddress(typed: string): Address {
  const text = typed.trim();
  if (text === "") return { ok: false, why: `Type its address, ${EXAMPLE}.` };
  if (baseUrlCharacterProblem(text) !== undefined)
    return { ok: false, why: `An address has no spaces, ${EXAMPLE}.` };
  let url = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) {
    const host = /^\[[^\]]*\]|^[^/:?#]*/u.exec(text)?.[0] ?? "";
    url = `${isLoopbackHost(host) ? "http" : "https"}://${text}`;
  }
  url = url
    .replace(/\/(?:chat\/completions|completions|models|responses)\/*$/iu, "")
    .replace(/\/+$/u, "");
  const problem = baseUrlProblem(url);
  if (problem === undefined) {
    const { hostname, search, hash } = new URL(url);
    if (search !== "" || hash !== "")
      return { ok: false, why: "Leave out the part from the ? or # on. A key is asked for next." };
    const isName = isLoopbackHost(hostname) || hostname.includes(".") || hostname.startsWith("[");
    return isName
      ? { ok: true, url }
      : { ok: false, why: `That is no address. Type it whole, ${EXAMPLE}.` };
  }
  if (/^must use https/u.test(problem))
    return { ok: false, why: "An address on another computer has to begin with https://." };
  if (/key|password/u.test(problem))
    return { ok: false, why: "Leave the key out of the address. A key is asked for next." };
  return { ok: false, why: `That is no address. Type it whole, ${EXAMPLE}.` };
}

/** `api.example.com`, or `127.0.0.1:8000`: how the screen names the service. */
export const addressName = (url: string): string => new URL(url).host;

export type ServiceAnswer =
  | { readonly kind: "models"; readonly url: string; readonly ids: readonly string[] }
  /** It answers, but does not say which models it has. */
  | { readonly kind: "no-list"; readonly url: string }
  /** `isRefused`: the service did not take the key. Otherwise the same key can be tried again. */
  | { readonly kind: "key"; readonly why: string; readonly isRefused: boolean }
  | { readonly kind: "address"; readonly why: string };

/** Asks the service for its models. An address without a path is tried with `/v1` first, where nearly every such service answers. */
export async function askForModels(
  url: string,
  key: string,
  host: OwnServiceHost,
): Promise<ServiceAnswer> {
  const path = new URL(url).pathname.replace(/\/+$/u, "");
  const places =
    path === "" ? [`${url}/v1`, url] : /\/v\d[^/]*$/u.test(path) ? [url] : [url, `${url}/v1`];
  const secret = pastedApiKey(key);
  const name = addressName(url);
  let answer: ServiceAnswer | undefined;
  const refusal = providerRefusal(host.env, serviceId(url, host).id, url);
  if (refusal !== undefined) return { kind: "address", why: refusal };
  for (const place of places) {
    const found = await modelsAtAddress(
      {
        id: serviceId(place, host).id,
        baseUrl: place,
        headers: secret === "" ? {} : { authorization: `Bearer ${secret}` },
      },
      { env: host.env, ...(host.fetch !== undefined ? { fetch: host.fetch } : {}) },
    );
    const ids = found.ok
      ? found.models.filter((model) => model.hidden !== true).map((model) => model.id)
      : [];
    if (ids.length > 0) return { kind: "models", url: place, ids };
    if (!found.ok && ownField(found, "refused") === true)
      return { kind: "address", why: found.error };
    const status = found.ok ? undefined : ownField(found, "status");
    if (status === 401 || status === 403) {
      return {
        kind: "key",
        isRefused: true,
        why: secret === "" ? `${name} wants a key.` : `${name} did not accept this key.`,
      };
    }
    if (status !== undefined && (status >= 500 || status === 429)) {
      return {
        kind: "key",
        isRefused: false,
        why: `${name} has a problem now (${status}). Enter tries it again.`,
      };
    }
    if (!found.ok && /^could not fetch it/u.test(found.error))
      return { kind: "address", why: `Nothing answers at ${name}.` };
    answer ??= { kind: "no-list", url: place };
  }
  return answer!;
}

/** The name a new service gets: made from its address, with a number behind it where that name is taken. */
export function serviceId(
  url: string,
  host: OwnServiceHost,
): { readonly id: string; readonly replaces: boolean; readonly label?: string } {
  const { providers } = loadModelRegistry({
    env: host.env,
    ...(host.cwd !== undefined ? { projectRoot: host.cwd } : {}),
  });
  const listed = new Set(
    loadCustomProviders(host.env)
      .filter(({ source }) => source === undefined)
      .map(({ id }) => id.toLowerCase()),
  );
  const first = providerIdFromBaseUrl(url);
  for (let count = 1; ; count += 1) {
    const id = count === 1 ? first : `${first}-${count}`;
    const there = providers.find((provider) => provider.id === id);
    if (there === undefined && !listed.has(id)) return { id, replaces: false };
    // The same address again is the same service with another key. What the person set there by hand stays.
    if (there?.layer === "global" && there.baseUrl === url && there.headers === undefined)
      return { id, replaces: true, ...(there.label !== undefined ? { label: there.label } : {}) };
  }
}

export type SavedService =
  | { readonly ok: true; readonly id: string; readonly model: string }
  | { readonly ok: false; readonly why: string };

/** Saves the service, its key and its models. `model`: the one name the person typed, for a service that gives no list. */
export async function saveService(
  service: { readonly url: string; readonly key: string } & (
    | { readonly ids: readonly string[] }
    | { readonly model: string }
  ),
  host: OwnServiceHost,
): Promise<SavedService> {
  const secret = pastedApiKey(service.key);
  const { id, replaces, label } = serviceId(service.url, host);
  const model = "model" in service ? service.model : bestModel(service.ids)!;
  const run = (argv: readonly string[], stdin?: string): Promise<string> =>
    runModelRegistryArgv(argv, {
      env: host.env,
      ...(host.cwd !== undefined ? { cwd: host.cwd } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
      ...(host.fetch !== undefined ? { fetch: host.fetch } : {}),
    });
  const added = await run(
    [
      "providers",
      "add",
      "--openai-compatible",
      service.url,
      "--id",
      id,
      ...(secret === "" ? ["--keyless"] : ["--key-stdin"]),
      "--default-model",
      model,
      "--label",
      label ?? new URL(service.url).host, // `local-9100` is a name for commands, a person knows the address
      ...(replaces ? ["--replace"] : []),
      ...("ids" in service ? ["--discover"] : []),
      "--json",
    ],
    secret === "" ? undefined : secret,
  );
  if (!isDone(added, "provider-add")) return { ok: false, why: whyNot(added) };
  if ("model" in service) {
    const named = await run(["models", "add", model, "--provider", id, "--json"]);
    if (!isDone(named, "add") && !/already/iu.test(named)) return { ok: false, why: whyNot(named) };
  }
  return { ok: true, id, model };
}

/** Saves the name of a model for a service that was saved without one. */
export async function saveModelOf(
  id: string,
  model: string,
  host: OwnServiceHost,
): Promise<SavedService> {
  const said = await runModelRegistryArgv(["models", "add", model, "--provider", id, "--json"], {
    env: host.env,
    ...(host.cwd !== undefined ? { cwd: host.cwd } : {}),
  });
  return isDone(said, "add") || /already/iu.test(said)
    ? { ok: true, id, model }
    : { ok: false, why: whyNot(said) };
}

function isDone(printed: string, action: string): boolean {
  return printed.split("\n").some((line) => {
    if (!line.startsWith("{")) return false;
    try {
      const said = JSON.parse(line) as { readonly modelRegistry?: { readonly action?: string } };
      return said.modelRegistry?.action === action;
    } catch {
      return false;
    }
  });
}

const whyNot = (printed: string): string => {
  const line = printed.split("\n").find((text) => text.trim() !== "" && !text.startsWith("{"));
  return `It could not be saved. ${line?.trim() ?? ""}`.trim();
};
