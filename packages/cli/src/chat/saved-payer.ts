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

/** Whether `maker` takes no key from `omega login`: a server on this computer, the `claude` program, a gateway, Vertex AI. */
function needsNoKey(maker: string): boolean {
  const entry = chatProviderCatalogEntryForBackend(maker);
  return entry !== undefined && (entry.keyless === true || entry.credential !== "omega-connect");
}

/** Whether a chat on a sign-in goes to the `maker` that `--model` names: it needs no key, or there is one for it. */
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
): string | undefined {
  const entry = chatProviderCatalogEntryForBackend(maker);
  const name = (entry?.label ?? maker).replace(/ \(.*\)$/u, "");
  const stay = "To stay on the sign-in, start without --model or name an OpenAI model.";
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
