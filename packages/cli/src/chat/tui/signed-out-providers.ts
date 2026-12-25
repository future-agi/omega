import { loadAuthKeyringStrict, normalizeProviderId } from "../../auth/keyring.js";
import { vendorForBackend } from "../../connect/vendor-metadata.js";
import { holdsKeyFor, type KeyHomes } from "../key-homes.js";

/** Why an automatic change did not start. The note about it finds these words (`describeFailoverSwitchFailure`). */
export const SIGNED_OUT_OF_IT = "you signed out of it, and only you change this chat to it.";

/** Whether one place has a saved key or sign-in for a provider. A place that can not be read counts as having one. */
type SavedIn = (provider: string) => boolean;

/** The places a chat with these key homes reads a saved key from. */
export function savedKeyPlaces(
  { own, base }: KeyHomes,
  env: NodeJS.ProcessEnv,
): readonly SavedIn[] {
  return [
    ...[...new Set([own, base])].map((home) => (provider: string) => holdsKeyFor(provider, home)),
    (provider) => {
      try {
        const id = normalizeProviderId(provider);
        return id !== undefined && loadAuthKeyringStrict(env).providers[id] !== undefined;
      } catch {
        return true;
      }
    },
  ];
}

function providerId(vendor: string): string {
  const id = vendorForBackend(vendor) ?? vendor.trim().toLowerCase();
  return id === "future-agi" ? "gateway" : id;
}

/** A ChatGPT sign-in is one of the two ways to OpenAI: after a sign-out of it, Omega does not go to an OpenAI key unasked. */
const CHATGPT = "openai-chatgpt";

/**
 * The providers a person signed out of while the chat runs, in it or in another window. Omega does not change the chat to
 * one of them by itself: `/model` still goes there, and a new sign-in ends it.
 */
export class SignedOutProviders {
  private readonly here = new Set<string>();
  /** Those that {@link leftOutNote} has named. */
  private readonly named = new Set<string>();
  /** The places that had a saved key of each provider while this chat ran. */
  private readonly seen = new Map<string, Set<SavedIn>>();
  /** The person saved an OpenAI key in this chat after the sign-out of ChatGPT. */
  private openAiAgain = false;

  constructor(private readonly places: readonly SavedIn[]) {}

  /** Remembers where these providers have a saved key now. */
  look(vendors: Iterable<string>): void {
    const ids = new Set([...vendors].map(providerId));
    if (ids.has("openai")) ids.add(CHATGPT);
    for (const id of ids) {
      for (const place of this.places) {
        if (this.seen.get(id)?.has(place) === true || !place(id)) continue;
        this.seen.set(id, (this.seen.get(id) ?? new Set()).add(place));
      }
    }
    if (!this.gone(CHATGPT)) this.openAiAgain = false;
  }

  signOut(vendors: Iterable<string>): void {
    for (const vendor of vendors) {
      this.here.add(providerId(vendor));
      if (providerId(vendor) === CHATGPT) this.openAiAgain = false;
    }
  }

  signIn(vendor: string): void {
    const id = providerId(vendor);
    this.here.delete(id);
    this.named.delete(id);
    if (id === CHATGPT) this.named.delete("openai");
    this.seen.delete(id);
    if (id === "openai") this.openAiAgain = true;
    this.look([vendor]);
  }

  has(vendor: string): boolean {
    return this.signedOutOf(vendor) !== undefined;
  }

  private gone(id: string): boolean {
    return this.here.has(id) || [...(this.seen.get(id) ?? [])].some((place) => !place(id));
  }

  /** The sign-in whose end keeps Omega from `vendor`: its own, or that of ChatGPT for OpenAI. */
  private signedOutOf(vendor: string): string | undefined {
    const id = providerId(vendor);
    if (this.gone(id)) return id;
    return id === "openai" && !this.openAiAgain && this.gone(CHATGPT) ? CHATGPT : undefined;
  }

  /** Why Omega leaves `vendor` out, how the person signs in again, and what goes there. */
  about(vendor: string): {
    readonly reason: string;
    readonly signIn: string;
    readonly model: string;
  } {
    const of = this.signedOutOf(vendor) ?? providerId(vendor);
    return of === providerId(vendor)
      ? { reason: "you signed out of it", signIn: of, model: `/model ${vendor}` }
      : { reason: `you signed out of ${of}`, signIn: of, model: `/model ${vendor}/<id>` };
  }

  /** Those of `vendors` that Omega leaves out when it chooses by itself. The provider in use is not a change. */
  among(vendors: readonly string[], inUse: string): ReadonlySet<string> {
    this.look(vendors);
    const left = vendors.filter(
      (vendor) => providerId(vendor) !== providerId(inUse) && this.has(vendor),
    );
    return new Set(left.map((vendor) => vendor.trim().toLowerCase()));
  }

  /** For the line that names an automatic choice: which providers it left out. Each is named once. */
  leftOutNote(left: ReadonlySet<string>, lineChat = false): string {
    const fresh = [...left].filter((vendor) => !this.named.has(providerId(vendor)));
    for (const vendor of fresh) this.named.add(providerId(vendor));
    if (fresh.length === 0) return "";
    const each = fresh.map((vendor) => {
      const { reason, signIn, model } = this.about(vendor);
      const way = lineChat ? `omega login ${signIn} signs in again` : `${model} goes there`;
      return `${vendor} (${reason}; ${way})`;
    });
    return ` — left out: ${each.join(", ")}`;
  }
}
