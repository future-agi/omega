import type { ConnectVendor } from "../connect/store.js";
import { inspectFastAuthStatus, type FastAuthVendorStatus } from "../startup-fast-path.js";
import { chatVendorName, withoutRefusedEnvKeys } from "./unnamed-model.js";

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

/**
 * What a chat saved for a ChatGPT sign-in says when `--model` names another maker's model: whose key pays for it now and how
 * to stay, or, without a key of that maker, that it stays and how to add one.
 */
export function otherMakerLine(
  vendor: ConnectVendor,
  model: string,
  env: NodeJS.ProcessEnv,
): string {
  const name = chatVendorName(vendor);
  const paying = payingCredential(vendor, env);
  if (paying === undefined)
    return `This chat stays on your ChatGPT sign-in, which has no ${model}: there is no key for ${name} here. Add one with \`omega login ${vendor} --api-key\`.`;
  const credential =
    paying.envVar !== undefined
      ? `the key in ${paying.envVar}`
      : paying.authMode === "oauth"
        ? "your saved sign-in"
        : "your saved key";
  return `${name} answers and is paid with ${credential}, not with your ChatGPT sign-in. To stay on the sign-in, start without --model or name an OpenAI model.`;
}
