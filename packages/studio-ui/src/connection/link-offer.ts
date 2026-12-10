// A link's key offered to a tab that already holds another key: one concern. The link's key is asked about on its own
// (GET info with a separate client: the page's connection, its key, its gate and this tab's slot are untouched), then the
// page asks whether to sign in as the caller the server named for it. Only an explicit yes switches (StudioConnection.useKey,
// which stores it); Cancel keeps the current key. A link's key the server does not accept (401, 403, no answer, another
// protocol) is a refusal: nothing switches, nothing asks to switch, and the page says the link's key was not accepted. A link's
// key used without asking in a tab that was signed in before (key-links.ts) is said once the server accepts it: "signed-in".

import { StudioClient, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { gateForInfo } from "./gate.js";

export type LinkOffer =
  | { readonly kind: "checking" }
  | { readonly kind: "ask"; readonly caller: StudioCaller | null; readonly server: StudioInfo["server"]["name"] | undefined }
  | { readonly kind: "refused" }
  | { readonly kind: "signed-in"; readonly caller: StudioCaller | null };

/** Asks the server about a key with a client of its own. */
export type KeyProbe = (token: string) => Promise<StudioInfo>;

export function separateProbe(baseUrl: string): KeyProbe {
  return (token) => new StudioClient({ baseUrl, token, fetch: (input, init) => fetch(input, init) }).info();
}

export class LinkKeyOffers {
  private shown: LinkOffer | undefined;
  /** The offered key, held here only (never shown, never stored) until a yes hands it to the connection. */
  private token: string | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly probe: KeyProbe) {
    this.subscribe = this.subscribe.bind(this);
    this.snapshot = this.snapshot.bind(this);
  }

  /** What the page shows about an offered key, if any (for useSyncExternalStore). */
  snapshot(): LinkOffer | undefined { return this.shown; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A link's key arrived in a tab holding another: ask the server about it, apart from the page's connection. A newer link replaces it. */
  offer(token: string): void {
    this.token = token;
    const checking: LinkOffer = { kind: "checking" };
    this.set(checking);
    let answer: Promise<StudioInfo>;
    try { answer = this.probe(token); } catch (error) { answer = Promise.reject(error); }
    answer.then((info) => {
      if (this.shown !== checking) return;
      this.set(gateForInfo(info).kind === "ready" ? { kind: "ask", caller: info.caller ?? null, server: info.server?.name } : { kind: "refused" });
    }, () => {
      if (this.shown === checking) this.set({ kind: "refused" });
    });
  }

  /**
   * A link's key was used without asking in a tab that was signed in before: once its use answers ready (`answer`, useKey's
   * gate), the page says who the tab is now. A question already showing, or a newer link, is left as it is.
   */
  signedIn(answer: unknown): void {
    const before = this.shown;
    void Promise.resolve(answer).then((gate) => {
      if (this.shown !== before || this.shown?.kind === "checking" || this.shown?.kind === "ask") return;
      const ready = gate as { readonly kind?: unknown; readonly info?: StudioInfo } | undefined;
      if (ready?.kind !== "ready" || ready.info === undefined) return;
      this.token = undefined;
      this.set({ kind: "signed-in", caller: ready.info.caller ?? null });
    }, () => undefined);
  }

  /** The explicit yes: the connection switches to the offered key (and stores it). Only an accepted key can be switched to. */
  accept(useKey: (token: string) => unknown): void {
    const token = this.token;
    if (this.shown?.kind !== "ask" || token === undefined) return;
    this.clear();
    useKey(token);
  }

  /** Cancel, or the refusal read: the current key stays; the offered key is dropped. */
  dismiss(): void { this.clear(); }

  private clear(): void {
    this.token = undefined;
    this.set(undefined);
  }

  private set(next: LinkOffer | undefined): void {
    this.shown = next;
    for (const listener of [...this.listeners]) listener();
  }
}
