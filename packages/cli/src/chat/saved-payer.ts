import type { ModelProvider } from "@omega/core";
import type { ConnectVendor } from "../connect/store.js";
import { keysForbidden } from "../connect/own-address.js";
import { providerCredential } from "../connect/provider-credential.js";
import {
  VENDOR_PROFILES,
  vendorApiKeyEnvNames,
  vendorForBackend,
} from "../connect/vendor-metadata.js";
import { inspectFastAuthStatus, type FastAuthVendorStatus } from "../startup-fast-path.js";
import { readChatModelMemory, withoutRefusedEnvKeys } from "./chat-model-memory.js";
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
  const { vendors, oneKeyGateway } = inspectFastAuthStatus(
    env,
    undefined,
    [vendor],
    keysForbidden(env),
  );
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
  return oneKeyGateway !== undefined ? "gateway" : undefined;
}

/** The key or sign-in a request to `vendor` is paid with. A key the person said no to is none. */
export function payingCredential(
  vendor: string,
  env: NodeJS.ProcessEnv,
): FastAuthVendorStatus | undefined {
  return inspectFastAuthStatus(
    withoutRefusedEnvKeys(env),
    undefined,
    [vendor],
    keysForbidden(env),
  ).vendors.find((entry) => entry.vendor === vendor && entry.configured);
}

/**
 * The line for a saved sign-in that `provider` sends to a server which a variable names: who gets it, and how to send a key
 * instead. Undefined for every other request.
 */
export function signInElsewhereLine(
  provider: ModelProvider | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const sent = providerCredential(provider);
  if (sent?.elsewhere === undefined) return undefined;
  const { host, variable } = sent.elsewhere;
  const name = sent.vendor === "anthropic" ? "Claude" : providerName(sent.vendor);
  const line = `Your saved ${name} sign-in goes to ${host}, the server in ${variable}.`;
  const vendor = vendorForBackend(sent.vendor);
  if (vendor === undefined || keysForbidden(env)) return line;
  const { refusedEnvKeys } = readChatModelMemory(env);
  const declined = vendorApiKeyEnvNames(vendor).find((key) => refusedEnvKeys.includes(key));
  return declined === undefined
    ? `${line} To send a key there instead, set ${VENDOR_PROFILES[vendor].apiKeyEnv}.`
    : `${line} You said no to the key in ${declined}. To send a key there instead: omega login ${vendor} --api-key.`;
}

/** Says {@link signInElsewhereLine} on stderr, for a command that is no chat. */
export function saySignInElsewhere(provider: ModelProvider, env: NodeJS.ProcessEnv): void {
  const line = signInElsewhereLine(provider, env);
  if (line !== undefined) process.stderr.write(`omega: ${line}\n`);
}

/** Whether `maker` takes no key from `omega login`: a server on this computer, the `claude` program, a gateway, Vertex AI. */
function needsNoKey(maker: string): boolean {
  const entry = chatProviderCatalogEntryForBackend(maker);
  return entry !== undefined && (entry.keyless === true || entry.credential !== "omega-connect");
}

/** Whether a chat on a sign-in goes to the `maker` that a model name names: it needs no key, or there is one for it. */
export function makerCanAnswer(maker: string, env: NodeJS.ProcessEnv): boolean {
  return needsNoKey(maker) || payingCredential(maker, env) !== undefined;
}

/**
 * What a chat saved for a ChatGPT sign-in says when `--model` names another maker's model: whose key pays for it now and how
 * to stay, or, without a key of that maker, that it stays and how to add one. Nothing for a provider that starts another way
 * (`--backend vertex`): that start says itself what it needs.
 */
export function otherMakerLine(
  maker: string,
  model: string,
  env: NodeJS.ProcessEnv,
  how = "start without --model or name an OpenAI model",
): string | undefined {
  const entry = chatProviderCatalogEntryForBackend(maker);
  const name = (entry?.label ?? maker).replace(/ \(.*\)$/u, "");
  const stay = `To stay on the sign-in, ${how}.`;
  if (needsNoKey(maker) && entry?.keyless !== true) return undefined;
  if (entry?.keyless === true) return `${name} answers, not your ChatGPT sign-in. ${stay}`;
  const paying = payingCredential(maker, env);
  if (paying === undefined)
    return `This chat stays on your ChatGPT sign-in, which has no ${model}: there is no key for ${name} here. Add one with \`omega login ${maker} --api-key\`.`;
  const credential =
    paying.envVar !== undefined
      ? `the key in ${paying.envVar}`
      : paying.authMode === "oauth"
        ? "your saved sign-in"
        : "your saved key";
  return `${name} answers and is paid with ${credential}, not with your ChatGPT sign-in. ${stay}`;
}

/** `Claude Code` or `Mistral`: the provider's name without the note in brackets. */
const providerName = (id: string): string =>
  (chatProviderCatalogEntryForBackend(id)?.label ?? id).replace(/ \(.*\)$/u, "");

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
  const variable = sent.source === "env" ? payingCredential(sent.vendor, env)?.envVar : undefined;
  const credential =
    variable !== undefined
      ? `the key in ${variable}`
      : sent.authMode === "oauth"
        ? "your saved sign-in"
        : "your saved key";
  const before = providerName(saved);
  return `${providerName(sent.vendor)} answers and is paid with ${credential}, not your saved provider ${before}. To stay on ${before}, start without --model or name one of its models.`;
}

/** The line for a `/model` that takes a chat off a ChatGPT sign-in to another maker or an OpenAI key; undefined for every other switch. */
export function leftSignInLine(
  left: string | undefined,
  vendor: string,
  model: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const to = vendorForBackend(vendor);
  if (left === undefined || !left.startsWith("openai") || to === undefined) return undefined;
  if (to === left || savedPayer(left, env) !== "sign-in") return undefined;
  // `openai` and `openai-chatgpt` may be the same sign-in: only a key of OpenAI's is another payer.
  if (to.startsWith("openai") && payingCredential(to, env)?.authMode === "oauth") return undefined;
  return makerCanAnswer(to, env)
    ? otherMakerLine(to, model, env, `type /model ${left} to go back`)
    : undefined;
}

/** The line for a chat that went to the only provider set up that lists `model`: who answers, and with which key. */
export function onlyListerLine(
  { vendor, via }: { readonly vendor: string; readonly via?: string },
  model: string,
  { key, header }: { readonly key?: string; readonly header?: string } = {},
): string {
  const paid =
    via === "connect"
      ? " and is paid with your saved key"
      : via === "env"
        ? ` and is paid with ${key === undefined ? "its own key" : `the key in ${key}`}`
        : header !== undefined
          ? ` and gets ${header} in a header`
          : "";
  return `${vendor} answers${paid}: no other provider set up here lists ${model}. To use another one, start with --backend <provider>.`;
}
