import type { ModelProvider } from "@omega/core";
import type { ConnectVendor } from "../connect/store.js";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { providerCredential, type ProviderCredential } from "../connect/provider-credential.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { inspectFastAuthStatus, type FastAuthVendorStatus } from "../startup-fast-path.js";
import { withoutRefusedEnvKeys } from "./chat-model-memory.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";

/**
 * What pays for the chats saved for `vendor`: an address of the person's own in OPENAI_BASE_URL or ANTHROPIC_BASE_URL, a key of
 * its own, a sign-in, or the gateway's one key, which stands in for a vendor without either; undefined when nothing does. An
 * address and the gateway may serve any maker's models, so such a chat does not leave them for a model's name.
 */
export function savedPayer(
  vendor: string,
  env: NodeJS.ProcessEnv,
): "address" | "key" | "sign-in" | "gateway" | undefined {
  const { vendors, oneKeyGateway } = inspectFastAuthStatus(env, undefined, [vendor]);
  const own = vendors.find((entry) => entry.vendor === vendor && entry.configured);
  const signedIn = own?.authMode === "oauth";
  // As in `resolveConnectBackend`: a sign-in saved as `openai` gives way to an address only with OPENAI_API_KEY beside it, and
  // one saved as `openai-chatgpt` never does.
  const address =
    vendor === "anthropic"
      ? env.ANTHROPIC_BASE_URL
      : vendor === "openai" && (!signedIn || env.OPENAI_API_KEY?.trim())
        ? env.OPENAI_BASE_URL
        : undefined;
  if (address?.trim()) return "address";
  if (own !== undefined) return signedIn ? "sign-in" : "key";
  return oneKeyGateway !== undefined && !isLocalServerVendor(vendor) ? "gateway" : undefined;
}

/** The key or sign-in a request to `vendor` is paid with. A key the person said no to is none. */
export function payingCredential(
  vendor: string,
  env: NodeJS.ProcessEnv,
): FastAuthVendorStatus | undefined {
  return inspectFastAuthStatus(withoutRefusedEnvKeys(env), undefined, [vendor]).vendors.find(
    (entry) => entry.vendor === vendor && entry.configured,
  );
}

/** Whether `maker` is a server on this computer, which takes no key. */
const isKeyless = (maker: string): boolean =>
  chatProviderCatalogEntryForBackend(maker)?.keyless === true;

/** Whether `maker` starts another way than with a key from `omega login`: the `claude` program, a gateway, Vertex AI. */
export function startsAnotherWay(maker: string): boolean {
  const entry = chatProviderCatalogEntryForBackend(maker);
  return entry !== undefined && entry.keyless !== true && entry.credential !== "omega-connect";
}

/** Whether a chat on a sign-in goes to the `maker` that a model name names: it needs no key, or there is one for it. */
export function makerCanAnswer(maker: string, env: NodeJS.ProcessEnv): boolean {
  return isKeyless(maker) || payingCredential(maker, env) !== undefined;
}

/** `Claude Code` or `Mistral`: the provider's name without the note in brackets. */
export function providerName(id: string): string {
  return (chatProviderCatalogEntryForBackend(id)?.label ?? id).replace(/ \(.*\)$/u, "");
}

/** The key or sign-in that `sent` is, by the name of its variable where it has one. */
function credentialName(sent: ProviderCredential, env: NodeJS.ProcessEnv): string {
  const variable = sent.source === "env" ? payingCredential(sent.vendor, env)?.envVar : undefined;
  if (variable !== undefined) return `the key in ${variable}`;
  // An added provider names its own variable, which is not among Omega's.
  if (sent.source === "env") return "its own key";
  return sent.authMode === "oauth" ? "your saved sign-in" : "your saved key";
}

/**
 * The line for a `--model` that took a chat off the provider saved as `savedBackend`: who answers, with whose key, and how to
 * stay. It reads the credential that `provider` sends; undefined while the saved provider is asked, and for a server that
 * takes no key.
 */
export function leftSavedProviderLine(
  savedBackend: string | undefined,
  provider: ModelProvider,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const saved = vendorForBackend(savedBackend);
  const sent = providerCredential(provider);
  if (saved === undefined || sent === undefined || sent.vendor === saved) return undefined;
  if (saved.startsWith("openai") && sent.vendor.startsWith("openai")) return undefined;
  const before = providerName(saved);
  return `${providerName(sent.vendor)} answers and is paid with ${credentialName(sent, env)}, not your saved provider ${before}. To stay on ${before}, start without --model or name one of its models.`;
}

/**
 * Another maker's model that `--model` names for a chat saved for a ChatGPT sign-in, or for the key of `left`. Or, with nothing
 * saved, the model of `lister`, the only provider set up that lists it.
 */
export type TypedOverSignIn =
  | {
      readonly maker: ConnectVendor;
      readonly model: string;
      readonly left?: ConnectVendor;
      readonly lister?: undefined;
    }
  | {
      readonly lister: string;
      readonly model: string;
      /** The variables it takes its key from, or sends in a header. */
      readonly variables: { readonly key?: string; readonly header?: string };
    };

/**
 * What such a chat says once its provider is built, from the credential that provider sends: who pays now and how to stay on
 * the sign-in, or, when the sign-in is still asked, that there is no key of that maker and how to add one. A chat that left a
 * key of its own says something only when the gateway's one key pays now. A chat that went to the only provider that lists
 * the model says so.
 */
export function typedOverSignInLine(
  typed: TypedOverSignIn,
  provider: ModelProvider,
  resolvedVendor: string | undefined,
  env: NodeJS.ProcessEnv,
  how = "start without --model or name an OpenAI model",
): string | undefined {
  const sent = providerCredential(provider);
  if (typed.lister !== undefined) {
    const { key, header } = typed.variables;
    const own = sent?.source === "env" && key !== undefined ? `the key in ${key}` : undefined;
    const paid =
      sent !== undefined
        ? ` and is paid with ${own ?? credentialName(sent, env)}`
        : header !== undefined
          ? ` and gets ${header} in a header`
          : "";
    return `${typed.lister} answers${paid}: no other provider set up here lists ${typed.model}. To use another one, start with --backend <provider>.`;
  }
  const { maker, model, left } = typed;
  if (left !== undefined) return sent === undefined ? gatewayPaysLine(left, maker, env) : undefined;
  const asked = sent?.vendor ?? resolvedVendor ?? maker;
  if (asked.startsWith("openai") && !maker.startsWith("openai"))
    return `This chat stays on your ChatGPT sign-in, which has no ${model}: there is no key for ${providerName(maker)} here. Add one with \`omega login ${maker} --api-key\`.`;
  const paid = sent === undefined ? "" : ` and is paid with ${credentialName(sent, env)}`;
  return `${providerName(asked)} answers${paid}, not ${paid && "with "}your ChatGPT sign-in. To stay on the sign-in, ${how}.`;
}

/**
 * The line for a chat that leaves the key or sign-in of `from` for a provider that only the gateway's one key pays for: that
 * is another account. Undefined for every other move.
 */
export function gatewayPaysLine(
  from: ConnectVendor,
  to: ConnectVendor,
  env: NodeJS.ProcessEnv,
  stay = "start without --model",
): string | undefined {
  const payer = savedPayer(from, env);
  if (from === to || (payer !== "key" && payer !== "sign-in") || savedPayer(to, env) !== "gateway")
    return undefined;
  const before = payer === "sign-in" && from.startsWith("openai") ? "ChatGPT" : providerName(from);
  return `${providerName(to)} answers through the gateway and is paid with the key in AGENTCC_API_KEY, not with your ${before} ${payer}. To stay on ${before}, ${stay}.`;
}

/**
 * The line for a `/model` after which another account pays: a ChatGPT sign-in was left, or the gateway's one key takes over.
 * `before` is the provider the chat was on: a company rule may have put a key in place of the saved sign-in.
 */
export function leftPayerLine(
  left: string | undefined,
  vendor: string,
  model: string,
  provider: ModelProvider,
  env: NodeJS.ProcessEnv,
  before?: ModelProvider,
): string | undefined {
  const from = vendorForBackend(left);
  const to = vendorForBackend(vendor);
  if (from === undefined || to === undefined) return undefined;
  const how = `type /model ${left} to go back`;
  const gateway =
    providerCredential(provider) === undefined ? gatewayPaysLine(from, to, env, how) : undefined;
  if (gateway !== undefined) return gateway;
  if (from === to || !from.startsWith("openai") || savedPayer(from, env) !== "sign-in")
    return undefined;
  if (providerCredential(before)?.authMode === "apiKey") return undefined;
  // `openai` and `openai-chatgpt` may be the same sign-in: only a key of OpenAI's is another payer.
  if (to.startsWith("openai") && providerCredential(provider)?.authMode !== "apiKey")
    return undefined;
  return typedOverSignInLine({ maker: to, model }, provider, to, env, how);
}
