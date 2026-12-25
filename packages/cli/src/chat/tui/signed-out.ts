import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import type { ProviderCredential } from "../../connect/provider-credential.js";

/** The next step after a sign-out, for the vendor that was signed out of. */
export function signInAgainLine(vendor: string): string {
  return `Sign in again with /login ${vendor}, or choose another model with /model.`;
}

/** Whether `next` was saved in the place of `removed`: the person has changed the key or signed in again. */
export function takesItsPlace(
  removed: ProviderCredential,
  next: ProviderCredential | undefined,
): boolean {
  return (
    next?.place !== undefined && next.place === removed.place && next.authMode === removed.authMode
  );
}

/**
 * Whether the person chose `next` with /login in this chat, wherever `removed` was saved (one of several accounts, say): it is
 * the one that /login writes. An API key after a sign-in is billed for each request, so that is still asked.
 */
export function chosenByLogin(
  removed: ProviderCredential,
  next: ProviderCredential | undefined,
): boolean {
  return (
    next?.source === "store" &&
    next.place === "connect" &&
    !(removed.authMode === "oauth" && next.authMode === "apiKey")
  );
}

/**
 * What is left after `removed` is gone, and how to choose it. Another key or account may be paid for by somebody else, or
 * for each request, so the chat never changes to it by itself. `variable` holds the key when it is in the environment.
 */
export function chooseWhatIsLeftLine(
  removed: ProviderCredential,
  next: ProviderCredential,
  variable: string | undefined,
): string {
  const { vendor } = next;
  const left =
    next.source === "env"
      ? `${variable ?? `A ${vendor} key`} is still set in the environment`
      : next.source === "key-file"
        ? `The ${vendor} key file in the Omega folder is still there`
        : `Another saved ${vendor} ${next.authMode === "oauth" ? "sign-in" : "key"} is still there`;
  const billed =
    removed.authMode === "oauth" && next.authMode === "apiKey"
      ? `, and ${vendor} bills each request with it`
      : "";
  return (
    `${left}${billed}. This chat does not change to it by itself: choose the model with /model to use it, ` +
    (removed.authMode === "oauth"
      ? `or sign in to your account again with /login ${vendor}.`
      : `or sign in again with /login ${vendor}.`)
  );
}

/** Which of several joined accounts answers now, when it is another one than before. */
export function otherAccountLine(
  before: ProviderCredential | undefined,
  now: ProviderCredential | undefined,
): string | undefined {
  if (before?.account === undefined || now?.account === undefined) return undefined;
  if (before.vendor !== now.vendor || before.account.id === now.account.id) return undefined;
  return `This chat now uses your saved ${now.vendor} account ${JSON.stringify(now.account.label)}.`;
}

/** A request that was not sent, or was stopped, because the credential it needs was removed. */
export class SignedOutError extends Error {
  constructor(
    readonly vendor: string,
    readonly reason?: string,
  ) {
    super(
      `The saved ${vendor} key or sign-in this chat used was removed, was replaced or does not work any more, so Omega does not send it. ` +
        (reason ??
          `If you replaced it, send your message again. If not: ${signInAgainLine(vendor)}`),
    );
    this.name = "SignedOutError";
  }
}

/** The {@link SignedOutError} in `error` or in one of its causes. */
export function signedOutErrorIn(error: unknown): SignedOutError | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof SignedOutError) return current;
    current = current.cause;
  }
  return undefined;
}

interface Watched {
  readonly stop: AbortController;
  removed: boolean;
}

/**
 * Stops every request that would send a removed credential. The live chat puts each provider request through it, so one
 * place covers the answer, helpers, team members, background work and the memory's own calls. A key from the environment
 * is never stopped: a sign-out does not remove it.
 */
export class SignedOutGate {
  private readonly watched = new Map<ProviderCredential, Watched>();

  /** `onRemoved` is called once for each credential that is found removed. */
  constructor(private readonly onRemoved: (credential: ProviderCredential) => void = () => {}) {}

  /** Whether `credential` may still be sent. A store that cannot be read right now does not count as a removal. */
  async allows(credential: ProviderCredential | undefined): Promise<boolean> {
    if (credential === undefined || credential.source === "env") return true;
    const entry = this.watch(credential);
    if (entry.removed) return false;
    const held = await credential.held().catch(() => true);
    if (!held && !entry.removed) {
      entry.removed = true;
      entry.stop.abort(new SignedOutError(credential.vendor));
      this.onRemoved(credential);
    }
    return !entry.removed;
  }

  /** Looks at every credential this chat has used, and stops the requests of those that are gone. */
  async recheck(): Promise<void> {
    await Promise.all([...this.watched.keys()].map((credential) => this.allows(credential)));
  }

  async generate(
    credential: ProviderCredential | undefined,
    request: ModelRequest,
    send: ModelProvider["generate"],
  ): Promise<ModelResponse> {
    if (credential === undefined || credential.source === "env") return await send(request);
    const stop = await this.admit(credential);
    try {
      return await send(withStop(request, stop));
    } catch (error) {
      throw stop.aborted && request.signal?.aborted !== true
        ? new SignedOutError(credential.vendor)
        : error;
    }
  }

  async *stream(
    credential: ProviderCredential | undefined,
    request: ModelRequest,
    send: NonNullable<ModelProvider["stream"]>,
  ): AsyncIterable<ModelStreamEvent> {
    if (credential === undefined || credential.source === "env") {
      yield* send(request);
      return;
    }
    const stop = await this.admit(credential);
    try {
      for await (const event of send(withStop(request, stop))) {
        if (stop.aborted) break;
        yield event;
      }
    } catch (error) {
      if (!stop.aborted || request.signal?.aborted === true) throw error;
    }
    if (stop.aborted && request.signal?.aborted !== true) {
      throw new SignedOutError(credential.vendor);
    }
  }

  private async admit(credential: ProviderCredential): Promise<AbortSignal> {
    if (!(await this.allows(credential))) throw new SignedOutError(credential.vendor);
    return this.watch(credential).stop.signal;
  }

  private watch(credential: ProviderCredential): Watched {
    let entry = this.watched.get(credential);
    if (entry === undefined) {
      entry = { stop: new AbortController(), removed: false };
      this.watched.set(credential, entry);
    }
    return entry;
  }
}

function withStop(request: ModelRequest, stop: AbortSignal): ModelRequest {
  return {
    ...request,
    signal: request.signal === undefined ? stop : AbortSignal.any([request.signal, stop]),
  };
}
