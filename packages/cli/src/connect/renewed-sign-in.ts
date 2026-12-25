import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { reason } from "../chat/workspace-root.js";
import type { ConnectCredential, ConnectVendor, OAuthCredentialBinding } from "./store.js";
import { VENDOR_PROFILES } from "./vendor-metadata.js";

/** The file a sign-in was read from, and how a renewed one gets into it. */
export interface SignInPlace {
  readonly file: string;
  /** Rejects when it could not be written. A file that has another sign-in by now is left alone, and that is no failure. */
  readonly save: (expected: OAuthCredentialBinding, next: ConnectCredential) => Promise<unknown>;
}

interface Kept {
  /** What the file has. */
  stored: OAuthCredentialBinding;
  /** What this process renewed it to and could not save. */
  unsaved?: ConnectCredential;
  /** Its writes, one after the other. */
  last: Promise<void>;
}

/** By the used sign-in that is still in the file. A provider built again reads that one, and the vendor takes it only once. */
const unsavedSignIns = new Map<string, Kept>();

/**
 * Saves a sign-in each time it was renewed. When the file cannot be written, the chat is told once, goes on with the
 * renewed one, and tries again before its next requests ({@link saveAgain}).
 */
export class RenewedSignIn {
  private readonly kept: Kept;

  constructor(
    private readonly vendor: ConnectVendor,
    private readonly place: SignInPlace,
    stored: OAuthCredentialBinding,
  ) {
    this.kept = unsavedSignIns.get(this.keyOf(stored)) ?? { stored, last: Promise.resolve() };
  }

  private keyOf(stored: OAuthCredentialBinding): string {
    return [this.place.file, this.vendor, stored.refreshToken?.reveal()].join("\0");
  }

  /** The sign-in to use instead of the one in the file: this process renewed that one and could not save it. */
  get unsaved(): ConnectCredential | undefined {
    return this.kept.unsaved;
  }

  save(next: ConnectCredential): Promise<void> {
    return this.inTurn(() => this.write(next));
  }

  /** Costs nothing unless a renewed sign-in is waiting to be saved. */
  async saveAgain(): Promise<void> {
    if (this.kept.unsaved === undefined) return;
    await this.inTurn(async () => {
      if ((await this.closed()) !== undefined) return;
      const next = this.kept.unsaved;
      if (next !== undefined) await this.write(next);
    });
  }

  /** Why the folder of the file cannot be written; undefined when it can. */
  async closed(): Promise<unknown> {
    return await access(path.dirname(this.place.file), constants.W_OK | constants.X_OK).then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    this.kept.last = this.kept.last.then(work, work);
    return this.kept.last;
  }

  private async write(next: ConnectCredential): Promise<void> {
    const { stored } = this.kept;
    try {
      await this.place.save(stored, next);
      this.kept.stored = {
        ...stored,
        accessToken: next.secret,
        ...(next.refreshToken !== undefined ? { refreshToken: next.refreshToken } : {}),
      };
      delete this.kept.unsaved;
      unsavedSignIns.delete(this.keyOf(stored));
    } catch (error) {
      this.kept.unsaved = next;
      unsavedSignIns.set(this.keyOf(stored), this.kept);
      // A vendor that lets the same refresh token be used again accepts the saved sign-in at the next start.
      if (next.refreshToken?.reveal() === stored.refreshToken?.reveal()) return;
      const name = (VENDOR_PROFILES[this.vendor]?.label ?? this.vendor).replace(/ \(.*\)$/u, "");
      tell(
        `The renewed ${name} sign-in could not be saved in ${this.place.file}: ${why((await this.closed()) ?? error)}. This chat goes on with it and tries again to save it before each request. If it cannot, the next start asks you to sign in again.`,
      );
    }
  }
}

function why(error: unknown): string {
  if (typeof (error as NodeJS.ErrnoException | undefined)?.code === "string") return reason(error);
  const [first] = (error instanceof Error ? error.message : String(error)).split("\n");
  return (first ?? "").replace(/\.$/u, "");
}

const onStderr = (line: string): void => {
  process.stderr.write(`omega: ${line}\n`);
};
let say: ((line: string) => void) | undefined = onStderr;
let told = false;
let waiting: string | undefined;

function tell(line: string): void {
  if (told) return;
  told = true;
  if (say === undefined) waiting = line;
  else say(line);
}

/** A full screen starts, where a line on stderr would break the picture: the line waits for {@link showUnsavedSignIn}. */
export function holdUnsavedSignIn(): void {
  say = undefined;
  told = false;
  waiting = undefined;
}

/** From now on `show` gets the line, also one that waited. Without `show` it goes to stderr, as in a script. */
export function showUnsavedSignIn(show: (line: string) => void = onStderr): void {
  say = show;
  const line = waiting;
  waiting = undefined;
  if (line !== undefined) show(line);
}
