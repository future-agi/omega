import type { ModelProvider } from "@omega/core";
import { providerCredential } from "../connect/provider-credential.js";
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
  return oneKeyGateway !== undefined ? "gateway" : undefined;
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

/** Whether a chat on a sign-in goes to the `maker` that `--model` names: it needs no key, or there is one for it. */
export function makerCanAnswer(maker: string, env: NodeJS.ProcessEnv): boolean {
  return isKeyless(maker) || payingCredential(maker, env) !== undefined;
}

/** `Claude Code` or `Mistral`: the provider's name without the note in brackets. */
export function providerName(id: string): string {
  return (chatProviderCatalogEntryForBackend(id)?.label ?? id).replace(/ \(.*\)$/u, "");
}

/** Another maker's model that `--model` names for a chat saved for a ChatGPT sign-in. */
export interface TypedOverSignIn {
  readonly maker: string;
  readonly model: string;
}

/**
 * What such a chat says once its provider is built, from the credential that provider sends: who pays now and how to stay on
 * the sign-in, or, when the sign-in is still asked, that there is no key of that maker and how to add one.
 */
export function typedOverSignInLine(
  { maker, model }: TypedOverSignIn,
  provider: ModelProvider,
  resolvedVendor: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const sent = providerCredential(provider);
  const asked = sent?.vendor ?? resolvedVendor ?? maker;
  if (asked === "openai" || asked === "openai-chatgpt")
    return `This chat stays on your ChatGPT sign-in, which has no ${model}: there is no key for ${providerName(maker)} here. Add one with \`omega login ${maker} --api-key\`.`;
  const variable = sent?.source === "env" ? payingCredential(asked, env)?.envVar : undefined;
  const credential =
    variable !== undefined
      ? `the key in ${variable}`
      : sent?.authMode === "apiKey"
        ? "your saved key"
        : "your saved sign-in";
  const paid = sent === undefined ? "" : ` and is paid with ${credential}`;
  return `${providerName(asked)} answers${paid}, not ${paid && "with "}your ChatGPT sign-in. To stay on the sign-in, start without --model or name an OpenAI model.`;
}
