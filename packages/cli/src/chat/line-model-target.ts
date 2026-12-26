import type { ModelProvider } from "@omega/core";
import { shadowedProviderNote } from "../connect/custom-provider-name.js";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { resolvedModelRefusal } from "../model-policy.js";
import { checkSignIn } from "../sign-in-policy.js";
import {
  addedProviderModels,
  addedProviderVariables,
  declinedAddedProviders,
} from "./added-provider-model.js";
import { CLAUDE_CODE_BACKEND } from "./claude-code-backend.js";
import { detectAllProviderOptions } from "./custom-providers/options.js";
import { loadManagedSettings } from "./managed-settings.js";
import { makerCanAnswer, savedPayer, type TypedOverSignIn } from "./saved-payer.js";
import { nameableModelsForVendor } from "./tui/model-catalog.js";
import { copilotTakes, OWN_MODELS_ONLY } from "./tui/model-query.js";
import { resolveTuiProviderRebind } from "./tui/provider-rebind.js";
import type { TuiModelOption } from "./tui/types.js";
import type { ChatCommandIo } from "./types.js";
import { optionsWithoutRefusedKeys } from "./unnamed-model.js";
import { valueAfter } from "./utils.js";

/** The provider and model a typed `/model <name>` names when they are not the session's own provider's. */
export interface LineModelTarget {
  readonly vendor: string;
  readonly model: string;
}

export interface LineModelTargetOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly options?: readonly TuiModelOption[];
  readonly vendorModels?: (option: TuiModelOption) => readonly string[];
  /** Where this chat was before, the last one at the end. */
  readonly used?: readonly LineModelTarget[];
}

/** The two ways to OpenAI's models: an API key, billed for each request, or a ChatGPT sign-in. */
const isOpenAi = (vendor: string | undefined): boolean =>
  vendor === "openai" || vendor === "openai-chatgpt";

/**
 * False for a route a line-mode `/model` never leaves: one that no provider's name binds again (a typed endpoint or the
 * one-key gateway, `<provider>/<endpoint>`), and your Claude Code sign-in, which knows Claude's models only and is not in
 * the list of providers a chat can come back to.
 */
export const canLeaveRoute = (route: string | undefined): boolean =>
  route !== undefined && !route.includes("/") && route !== CLAUDE_CODE_BACKEND;

/** OpenAI's own ids, listed or not; `gpt-oss-...` is served by others. */
const isOpenAiId = (id: string): boolean => /^(?:gpt-(?!oss)|o\d|codex|chatgpt)/u.test(id);

const isCustomProvider = (vendor: string): boolean => vendorForBackend(vendor) === undefined;

/**
 * True when the provider in use answers from the address in OPENAI_BASE_URL or ANTHROPIC_BASE_URL. The provider counts, not
 * the name it was saved under: `codex` and `gpt` are OpenAI, `claude` is Anthropic.
 */
export const onAddressFromEnv = (backend: string, env: NodeJS.ProcessEnv): boolean =>
  savedPayer(vendorForBackend(backend) ?? backend, env) === "address";

/** Where `mistral` or `qwen` may be the name of a model itself: a local server, a gateway, Azure deployments, your own provider. */
const namesModelsFreely = (backend: string): boolean => {
  const provider = vendorForBackend(backend) ?? backend;
  return isLocalServerVendor(provider) || provider === "azure" || provider === "gateway";
};

/** Providers that list only models they made themselves. */
const MAKERS: ReadonlySet<string> = new Set(
  [...OWN_MODELS_ONLY].filter((vendor) => vendor !== "groq" && vendor !== "cerebras"),
);

/** Providers whose name is a local model's too. */
const ALSO_LOCAL_MODELS: ReadonlySet<string> = new Set(["mistral", "qwen"]);

const servesOwnModelsOnly = (backend: string): boolean =>
  OWN_MODELS_ONLY.has(vendorForBackend(backend) ?? backend);

const catalogModels = (option: TuiModelOption): readonly string[] =>
  nameableModelsForVendor(option.vendor, option.defaultModel, option.authMode);

/**
 * Which other provider a line-mode `/model <name>` names: `<vendor>/<model>`, `<vendor>:<model>`, a provider's name alone,
 * or a model id that only another configured provider lists. `undefined` keeps the session's own provider and sends the
 * name as typed: an id that provider lists itself (`openai/gpt-oss-120b` on Groq, `openai/gpt-4o` on OpenRouter), an id
 * nobody lists, and every id on a route that may serve it itself: an aggregator, a gateway, a local server, a provider of
 * your own, or a proxy named by OPENAI_BASE_URL or ANTHROPIC_BASE_URL. While the person is signed in to ChatGPT, an OpenAI
 * model is asked with that sign-in, not billed to an API key: `codex`, `gpt` and an id alone always, `openai/<id>` unless
 * the chat used the key last or never was on the account. `openai` alone is the key. An id alone, and the exact id this
 * chat asked before, goes first to the provider it was on: a chat that left GitHub Copilot does not come back on a paid
 * key, also not for a GPT, Claude, Gemini or Grok id that Omega does not list there. On a local server, a gateway, such a
 * proxy and a provider of your own a provider's name alone stays too, unless this chat came from that provider.
 * `<name>/<model>` with the name of a provider of your own moves there from everywhere but such a proxy.
 */
export function lineModelTarget(
  typed: string,
  activeVendor: string | undefined,
  input: LineModelTargetOptions = {},
): LineModelTarget | undefined {
  const env = input.env ?? process.env;
  // A key the person said no to does not make its provider ready for a bare model id.
  const options = input.options ?? optionsWithoutRefusedKeys(detectAllProviderOptions(env), env);
  const vendorModels = input.vendorModels ?? catalogModels;
  const name = typed.trim();
  const lower = name.toLowerCase();
  const active = activeVendor?.toLowerCase();
  const byName = (vendor: string): TuiModelOption | undefined => {
    const id = vendor.toLowerCase();
    return (
      options.find((option) => option.vendor.toLowerCase() === id) ??
      options.find(
        (option) => option.vendor.toLowerCase() === vendorForBackend(vendor)?.toLowerCase(),
      )
    );
  };
  const listed = (option: TuiModelOption | undefined): readonly string[] =>
    option === undefined
      ? []
      : [option.defaultModel, ...vendorModels(option)].map((id) => id.toLowerCase());
  const own = active === undefined ? undefined : byName(active);
  const used = [...(input.used ?? [])].reverse().flatMap(({ vendor, model }) => {
    const option = byName(vendor);
    return option === undefined ? [] : [{ option, model }];
  });
  const lastOpenAi = [own?.vendor, ...used.map(({ option }) => option.vendor)].find(isOpenAi);
  const account = options.find(
    (option) =>
      option.vendor === "openai-chatgpt" && (option.configured || lastOpenAi === "openai-chatgpt"),
  );
  // A ChatGPT account must not turn into a billed OpenAI API key unasked. Every way out but `openai` alone goes through here.
  const moved = (option: TuiModelOption, model?: string, keyNamed = false): LineModelTarget => {
    const access = lastOpenAi ?? (keyNamed ? "openai" : "openai-chatgpt");
    const target =
      option.vendor === "openai" && option.authMode !== "oauth" && access === "openai-chatgpt"
        ? (account ?? option)
        : option;
    return { vendor: target.vendor, model: model ?? target.defaultModel };
  };

  const provider = byName(name);
  // The name of the provider this chat came from is the way back, also from a route that keeps every other name.
  if (
    provider !== undefined &&
    provider.vendor !== own?.vendor &&
    lower === provider.vendor.toLowerCase() &&
    !ALSO_LOCAL_MODELS.has(lower) &&
    used.some(({ option }) => option.vendor === provider.vendor)
  )
    return { vendor: provider.vendor, model: provider.defaultModel };
  if (active !== undefined && onAddressFromEnv(active, env)) return undefined;
  const ownProvider = own !== undefined && isCustomProvider(own.vendor);
  if (provider !== undefined) {
    // `mistral`, `qwen` and `solar` are ordinary names of local models too: there they never mean the paid service.
    if (
      ownProvider ||
      (active !== undefined && namesModelsFreely(active)) ||
      provider.vendor === own?.vendor
    )
      return undefined;
    if (lower === provider.vendor.toLowerCase())
      return { vendor: provider.vendor, model: provider.defaultModel };
    // `codex`, `gpt` and `claude` are words for a model. A ChatGPT account and a route that serves many makers' models
    // (Copilot, OpenRouter) take the word as it is; only the provider's own name leaves them. A chat that left such a
    // route goes back to the model it asked there.
    if (active !== undefined && !servesOwnModelsOnly(active)) return undefined;
    const before = used.find(({ model }) => model.toLowerCase().includes(lower));
    if (before !== undefined && !servesOwnModelsOnly(before.option.vendor))
      return { vendor: before.option.vendor, model: before.model };
    const target = moved(provider);
    return target.vendor === own?.vendor ? undefined : target;
  }
  const separator = name.search(/[/:]/u);
  const prefix = separator > 0 ? byName(name.slice(0, separator)) : undefined;
  if (prefix !== undefined && separator < name.length - 1 && isCustomProvider(prefix.vendor)) {
    const ids = listed(prefix);
    if (ids.includes(lower))
      return prefix.vendor === own?.vendor ? undefined : { vendor: prefix.vendor, model: name };
    // On the provider itself only an id it lists loses the name: a gateway's own ids may start with it.
    return prefix.vendor !== own?.vendor || ids.includes(lower.slice(separator + 1))
      ? { vendor: prefix.vendor, model: name.slice(separator + 1) }
      : undefined;
  }
  if (
    active !== undefined &&
    (own === undefined || !(OWN_MODELS_ONLY.has(own.vendor) || ownProvider))
  )
    return undefined;
  const ownIds = listed(own);
  // A provider of your own may serve `openai/<id>` without listing it, as LiteLLM does, or run `mistral:7b` itself. An
  // OpenAI id stays with the OpenAI access in use, not with another service that lists it too.
  if (
    ownProvider ||
    ownIds.includes(lower) ||
    (prefix === undefined && isOpenAi(own?.vendor) && isOpenAiId(lower))
  )
    return undefined;
  // Back to where this chat asked for exactly this, also `openai/gpt-4o` on OpenRouter, or to a provider that has the id.
  // On OpenAI itself, and for a chat that was there, `openai/<id>` is OpenAI's `<id>`.
  const isNamed = (vendor: string | undefined): boolean =>
    prefix !== undefined &&
    (prefix.vendor === vendor || (isOpenAi(prefix.vendor) && isOpenAi(vendor)));
  const before = used.find(
    ({ option, model }) =>
      !isNamed(own?.vendor) &&
      !isNamed(option.vendor) &&
      (model.toLowerCase() === lower ||
        (prefix === undefined &&
          (listed(option).includes(lower) || copilotTakes(option.vendor, lower, own?.vendor)))),
  );
  if (before === undefined && separator > 0 && separator < name.length - 1) {
    const model = name.slice(separator + 1);
    if (prefix === undefined) return undefined;
    // A route that serves many makers lists ids such as openai/...: a new one stays with it unless the maker lists it.
    const makerId = ownIds.some((id) => id.startsWith(lower.slice(0, separator + 1)));
    return makerId && !(prefix.configured && listed(prefix).includes(model.toLowerCase()))
      ? undefined
      : moved(prefix, model, true);
  }
  // An id alone names its maker (`claude-...`, `gemini-...`) or nobody: a host that also serves it does not take over a chat.
  const lister =
    before?.option ??
    options.find(
      (option) =>
        option.configured &&
        (active === undefined || MAKERS.has(option.vendor)) &&
        listed(option).includes(lower),
    );
  const target = lister === undefined ? undefined : moved(lister, name);
  return target?.vendor === own?.vendor ? undefined : target;
}

/**
 * The launch arguments with `--backend` filled in from a typed `--model <provider>/<model>`. A saved backend is only a default:
 * without this it swallowed the provider the person named, and `omega chat --model google/<id>` asked OpenAI for `google/<id>`.
 * An explicit `--backend` always wins, and with no saved backend only a provider of your own (`omega provider add`) is filled in,
 * by its name or for an id alone that only it lists ({@link onlyLister}); else the start says which ones list the id.
 * A chat paid by the gateway's one key stays there, and one on a sign-in goes only to a provider that has a key.
 */
export function argsWithNamedProvider(
  args: readonly string[],
  savedBackend: string | undefined,
  input: LineModelTargetOptions = {},
): readonly string[] {
  const typed = valueAfter(args, "--model")?.trim();
  if (!typed || typed.toLowerCase() === "auto" || valueAfter(args, "--backend") !== undefined)
    return args;
  // A name alone is a model for a saved provider that may serve any id: Ollama's `mistral` is not Mistral's paid service.
  if (savedBackend !== undefined && !/[/:]/u.test(typed) && !servesOwnModelsOnly(savedBackend))
    return args;
  // A gateway sign-in and OMEGA_CHAT_LIVE choose the gateway when nothing is saved: an id alone is a model there.
  if (
    savedBackend === undefined &&
    !/[/:]/u.test(typed) &&
    gatewayAnswers(input.env ?? process.env)
  )
    return args;
  const lister = savedBackend === undefined ? onlyLister(typed, input) : undefined;
  if (lister !== undefined) return [...args, "--backend", lister];
  const target = lineModelTarget(typed, savedBackend, input);
  // A saved provider of your own may be a proxy for any id: only the name of another one of yours leaves it.
  if (
    target !== undefined &&
    savedBackend !== undefined &&
    isCustomProvider(savedBackend) &&
    !isCustomProvider(target.vendor)
  )
    return args;
  if (
    target !== undefined &&
    savedBackend !== undefined &&
    !payerLeaves(
      vendorForBackend(savedBackend) ?? savedBackend,
      target.vendor,
      input.env ?? process.env,
    )
  )
    return args;
  // The saved provider takes the name as typed. Only a ChatGPT sign-in does not know `openai/<id>` for its own `<id>`.
  const stays =
    target?.vendor.toLowerCase() ===
    (vendorForBackend(savedBackend) ?? savedBackend)?.toLowerCase();
  if (
    target === undefined ||
    (stays && (target.vendor !== "openai-chatgpt" || target.model === typed)) ||
    (savedBackend === undefined &&
      (vendorForBackend(target.vendor) !== undefined ||
        typed.split(/[/:]/u)[0]!.toLowerCase() !== target.vendor.toLowerCase()))
  )
    return args;
  const at = args.indexOf("--model") + 1;
  return [...args.slice(0, at), target.model, ...args.slice(at + 1), "--backend", target.vendor];
}

/**
 * The provider of your own that an id alone means while nothing is saved: the only provider set up here that lists the id.
 * When another one lists it too, nobody can tell who should be paid, so it means none of them. One whose key the person
 * said no to is not set up here: that key pays only in a chat that names the provider.
 */
function onlyLister(id: string, input: LineModelTargetOptions): string | undefined {
  const env = input.env ?? process.env;
  const lower = id.toLowerCase();
  if (
    lower === "auto" ||
    /[/:]/u.test(id) ||
    vendorForBackend(id) !== undefined ||
    gatewayAnswers(env)
  )
    return undefined;
  const options = input.options ?? optionsWithoutRefusedKeys(detectAllProviderOptions(env), env);
  if (options.some(({ vendor }) => vendor.toLowerCase() === lower)) return undefined;
  const models =
    input.vendorModels ??
    ((option: TuiModelOption) => [
      ...catalogModels(option),
      ...addedProviderModels(option.vendor, env),
    ]);
  // One of yours that is named like a backend of Omega's own, such as `claude`, is never the one a chat uses.
  const isShadowed = ({ vendor }: TuiModelOption): boolean =>
    vendorForBackend(vendor) !== vendor && shadowedProviderNote(vendor, "") !== undefined;
  const declined = declinedAddedProviders(env);
  const listers = options.filter(
    (option) =>
      option.configured &&
      !declined.has(option.vendor) &&
      !isShadowed(option) &&
      [option.defaultModel, ...models(option)].some((listed) => listed.toLowerCase() === lower),
  );
  const [only] = listers;
  return listers.length === 1 && isCustomProvider(only!.vendor) ? only!.vendor : undefined;
}

function payerLeaves(saved: string, vendor: string, env: NodeJS.ProcessEnv): boolean {
  if (isCustomProvider(vendor) || (isOpenAi(vendor) && isOpenAi(saved))) return true;
  const payer = savedPayer(saved, env);
  return payer === "sign-in" ? makerCanAnswer(vendor, env) : payer !== "gateway";
}

/**
 * The other maker's model that `--model` names for a chat saved for a ChatGPT sign-in, or for a provider with a key of its own
 * when the gateway's one key pays for that maker (`typedOverSignInLine`). With nothing saved, the provider of your own that an
 * id alone went to.
 */
export function typedOverSignIn(
  args: readonly string[],
  savedBackend: string | undefined,
  input: LineModelTargetOptions = {},
): TypedOverSignIn | undefined {
  const env = input.env ?? process.env;
  const saved = vendorForBackend(savedBackend);
  const typed = valueAfter(args, "--model")?.trim();
  if (!typed || valueAfter(args, "--backend") !== undefined) return undefined;
  const lister = savedBackend === undefined ? onlyLister(typed, { ...input, env }) : undefined;
  if (lister !== undefined)
    return { lister, model: typed, variables: addedProviderVariables(lister, env) };
  if (saved === undefined) return undefined;
  const payer = savedPayer(saved, env);
  if (payer === "key") {
    const to = vendorForBackend(lineModelTarget(typed, savedBackend, { ...input, env })?.vendor);
    if (to === undefined || to === saved || savedPayer(to, env) !== "gateway") return undefined;
    return { maker: to, model: typed, left: saved };
  }
  if (payer !== "sign-in" || !isOpenAi(saved)) return undefined;
  const all = input.options ?? detectAllProviderOptions(env);
  // Asked as if every provider had a key, so that a missing one is named too.
  const target = lineModelTarget(typed, savedBackend, {
    ...input,
    env,
    options: all.map((option) => ({ ...option, configured: true })),
  });
  const vendor = vendorForBackend(target?.vendor);
  return vendor === undefined || isOpenAi(vendor) ? undefined : { maker: vendor, model: typed };
}

/** The saved provider that a typed `--model` may leave; undefined without one, and beside a `--backend`. */
export const savedProviderLeft = (
  args: readonly string[],
  savedBackend: string | undefined,
): string | undefined =>
  valueAfter(args, "--model") !== undefined && valueAfter(args, "--backend") === undefined
    ? savedBackend
    : undefined;

const gatewayAnswers = (env: NodeJS.ProcessEnv): boolean =>
  Boolean(env.OMEGA_CHAT_LIVE?.trim()) || loadGatewayAuth(env) !== undefined;

/**
 * Bind another provider in the middle of a line-mode chat, the way the full-screen chat's `/model` does. The company's rules
 * are asked here, once, for what was bound and before anything is sent. `typed` is the name the person typed.
 */
export async function rebindLineProvider(input: {
  readonly vendor: string;
  readonly model: string;
  readonly typed: string;
  readonly workspaceRoot: string;
  /** The organization the chat was started with, in `--org`. */
  readonly org?: string | undefined;
  readonly io: ChatCommandIo;
}): Promise<
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model: string;
      readonly keyInsteadOfSignIn?: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const env = input.io.env ?? process.env;
  const resolved = await resolveTuiProviderRebind({
    vendor: input.vendor,
    model: input.model,
    workspaceRoot: input.workspaceRoot,
    cwd: input.workspaceRoot,
    env,
    ...(input.io.fetch !== undefined ? { fetch: input.io.fetch } : {}),
  });
  if (!resolved.ok) return resolved;
  const { rebind } = resolved;
  const refusal = resolvedModelRefusal(env, rebind, { backend: input.vendor, model: input.typed });
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (rebind.source !== "claude-code") {
    // Claude Code is asked where it is resolved.
    const signIn = checkSignIn(loadManagedSettings(env).settings, env, {
      provider: rebind.provider,
      asked: input.vendor,
      named: true,
      method: rebind.loginMethod,
      org: input.org,
    });
    if (!signIn.allowed)
      return { ok: false, reason: `Blocked by managed settings: ${signIn.reason}` };
  }
  return {
    ok: true,
    provider: rebind.provider,
    model: rebind.model,
    ...(rebind.keyInsteadOfSignIn !== undefined
      ? { keyInsteadOfSignIn: rebind.keyInsteadOfSignIn }
      : {}),
  };
}
