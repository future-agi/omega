import type { ModelProvider } from "@omega/core";
import type { OtherServer } from "./other-server.js";
import type { ConnectCredential, ConnectVendor, EndedMark, OmegaConnectStore } from "./store.js";

/**
 * Where the credential a provider sends was read from. The key itself is not in this record: `held` answers, from the
 * place it was read, whether that key is still there.
 */
export interface ProviderCredential {
  readonly vendor: string;
  readonly source: "env" | "key-file" | "store";
  readonly authMode?: ConnectCredential["authMode"];
  /** The one entry it was read from. Another credential in the same place was put there instead of it. */
  readonly place?: string;
  /** Of several accounts in one place: the one that answers first. */
  readonly account?: { readonly id: string; readonly label: string };
  /** For a saved sign-in that goes to a server which a variable names, and not to the provider it was made for. */
  readonly elsewhere?: OtherServer | undefined;
  /** What was saved with it, such as the company's GitHub that a sign-in was made for. */
  readonly meta?: Readonly<Record<string, string>> | undefined;
  /** What an earlier chat noted about this entry of connect.json: the provider had ended it. */
  readonly ended?: EndedMark | undefined;
  /** Notes in connect.json that the provider ended this entry, or with undefined that it answers again. */
  readonly markEnded?: (ended: EndedMark | undefined) => Promise<boolean>;
  /**
   * Asked after the provider refused this entry: whether connect.json has a newer sign-in or key in its place. From then on
   * `held` is false, so the chat takes the newer one up as it does after a sign-out and a new sign-in.
   */
  readonly hasNewer?: () => Promise<boolean>;
  /** Whether the last try to renew this sign-in got no answer, so that a refused old token says nothing about it. */
  readonly renewalCutOff?: () => boolean;
  /** The models that the provider lists for this key, asked where the key is sent anyway; undefined when it does not say. */
  readonly models?: () => Promise<readonly string[] | undefined>;
  /** False once the credential was removed or replaced. Rejects when its store cannot be read. */
  readonly held: () => Promise<boolean>;
}

const credentials = new WeakMap<ModelProvider, ProviderCredential>();

/** Records the credential `provider` sends and returns `provider`. */
export function withProviderCredential(
  provider: ModelProvider,
  credential: ProviderCredential | undefined,
): ModelProvider {
  if (credential !== undefined) credentials.set(provider, credential);
  return provider;
}

/** The credential `provider` sends, when the code that built it recorded one. */
export function providerCredential(
  provider: ModelProvider | undefined,
): ProviderCredential | undefined {
  return provider === undefined ? undefined : credentials.get(provider);
}

/**
 * Whether connect.json still has `credential`. The tokens of a sign-in change with every refresh, so a sign-in counts as
 * the same one while the vendor has a sign-in of the same account; an API key counts by its value.
 */
export async function connectCredentialHeld(
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  credential: ConnectCredential,
): Promise<boolean> {
  const saved = (await store.load()).credentials;
  const now = Object.hasOwn(saved, vendor) ? saved[vendor] : undefined;
  if (now === undefined || now.authMode !== credential.authMode) return false;
  if (now.authMode === "apiKey") return now.secret.reveal() === credential.secret.reveal();
  const [before, after] = [credential.meta?.chatgptAccountId, now.meta?.chatgptAccountId];
  return before === undefined || after === undefined || before === after;
}

/** The part of the provider store that {@link providerAccountHeld} reads. */
interface ProviderAccounts {
  account(id: string): Promise<{ readonly status: string } | undefined>;
  resolveSecret(
    id: string,
  ): Promise<
    { readonly kind: string; readonly secret?: { reveal(): string } | undefined } | undefined
  >;
}

/** Whether the provider store still has account `id` with the API key `key` (a sign-in: with any token). */
export async function providerAccountHeld(
  store: ProviderAccounts,
  id: string,
  key: string | undefined,
): Promise<boolean> {
  const account = await store.account(id);
  if (account === undefined || account.status === "revoked") return false;
  const material = await store.resolveSecret(id);
  if (material === undefined) return false;
  return key === undefined
    ? material.kind !== "api-key"
    : material.kind === "api-key" && material.secret?.reveal().trim() === key.trim();
}
