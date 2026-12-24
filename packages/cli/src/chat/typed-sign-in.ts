import type { ModelProvider } from "@omega/core";
import type { ResolveConnectBackendOptions } from "../connect/backend.js";
import { isCodexSupportedModel } from "../connect/codex-models.js";
import { type ConnectVendor, OmegaConnectStore } from "../connect/store.js";
import { providerCredential } from "../connect/provider-credential.js";
import { usesOwnAddress } from "../connect/own-address.js";
import { vendorEnvApiKey } from "../connect/vendor-metadata.js";
import type { ChatBackendResolution } from "./backend-resolution.js";
import { keyHomeOf, keyHomes } from "./key-homes.js";
import { checkManagedLoginPolicy, loadManagedSettings } from "./managed-settings.js";
import { resolveDefaultConnectBackend } from "./previous-default-model.js";
import { chatProviderVendor } from "./provider-catalog.js";

const SIGN_INS = ["openai", "openai-chatgpt"] as const satisfies readonly ConnectVendor[];

/**
 * `--model openai/<model>` for a person who has no OpenAI key and is signed in with ChatGPT. A sign-in has an endpoint of its
 * own, which the slash form does not name, so the route for a key finds no credential. This is the start that `--backend openai`
 * makes, with the same request. Only a sign-in counts: undefined when there is none, and the caller says what is missing. A
 * `backend` that was named as well is the only provider the text may go to.
 */
export async function resolveTypedSignIn(
  named: string | undefined,
  backend: string | undefined,
  options: Omit<ResolveConnectBackendOptions, "vendor" | "model" | "store">,
  notice: (line: string) => void,
): Promise<Extract<ChatBackendResolution, { ok: true }> | undefined> {
  const [, provider, model] =
    /^\s*(openai|openai-chatgpt)\/([^/\s]+)\s*$/iu.exec(named ?? "") ?? [];
  if (provider === undefined || model === undefined) return undefined;
  const homes = keyHomes(options.env ?? process.env);
  const signIns = provider.toLowerCase() === "openai" ? SIGN_INS : [...SIGN_INS].reverse();
  for (const vendor of signIns) {
    if (backend !== undefined && chatProviderVendor(backend) !== vendor) continue;
    const credentialHome = keyHomeOf(vendor, homes);
    const store = new OmegaConnectStore({ dir: credentialHome });
    const resolved = await resolveDefaultConnectBackend(
      { ...options, vendor, model, exactModel: true, store },
      notice,
    );
    if (resolved.ok && resolved.authMode === "oauth")
      return {
        ok: true,
        provider: resolved.provider,
        model: resolved.model,
        impliedBackend: vendor,
        resolvedCredentialVendor: vendor,
        credentialHome,
        foundSignIn: true,
      };
  }
  return undefined;
}

/**
 * What a chat says at each start when `provider`, which `--model openai/<model>` named, sends an OpenAI API key while a
 * ChatGPT sign-in is saved: the key is billed for each request, and how to use the sign-in. Undefined when there is no other
 * way in, when the company does not allow it, or when the requests go to an address of the person's own.
 */
export async function keyBeforeSignInLine(
  vendor: ConnectVendor | undefined,
  provider: ModelProvider,
  model: string,
  env: NodeJS.ProcessEnv,
  options: { readonly chatTurns?: boolean; readonly onNotice?: unknown } | undefined,
): Promise<string | undefined> {
  const credential = providerCredential(provider);
  if (options?.chatTurns !== true || credential === undefined || credential.authMode === "oauth")
    return undefined;
  if (!SIGN_INS.some((each) => each === vendor) || usesOwnAddress("openai", env)) return undefined;
  const homes = keyHomes(env);
  const { settings } = loadManagedSettings(env);
  for (const signIn of SIGN_INS) {
    const store = new OmegaConnectStore({ dir: keyHomeOf(signIn, homes) });
    const saved = await store.load().catch(() => undefined);
    if (saved?.credentials[signIn]?.authMode !== "oauth") continue;
    const rules = { method: "oauth-browser", provider: signIn } as const;
    if (!checkManagedLoginPolicy(settings, rules).allowed) continue;
    const key =
      credential.source === "env"
        ? `the key in ${vendorEnvApiKey("openai", env)?.envVar ?? "the environment"}`
        : "your saved key";
    const named = isCodexSupportedModel(model, env) ? ` --model ${model}` : "";
    return `${options.onNotice === undefined ? "omega chat: " : ""}OpenAI bills each request with ${key}, and your ChatGPT sign-in is not used. To use the sign-in, start with: omega chat --backend ${signIn}${named}`;
  }
  return undefined;
}
