import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { realDirectorySync } from "./memory-file-durability.js";
import {
  refuseReplacedRootSync,
  StoreFileRefusedError,
  type StoreDirectoryPin,
  storeRootPin,
} from "./store-file-write.js";

/**
 * A file, or a folder of files, that is kept in the directory of a record store: it is used only while that directory is the one the store was opened
 * in. It asks the pin of `store`, or else the one of the record store that was opened there last. Where there is none, nothing is checked and the path
 * is used as it was given.
 */
export class StoreFolderCheck {
  /** The path in the resolved directory: a link to the directory is followed once, as the record store does it. */
  readonly filePath: string;
  private readonly directory: string;
  private readonly pin: StoreDirectoryPin | undefined;

  constructor(
    filePath: string,
    store?: { readonly filePath: string; readonly pin: StoreDirectoryPin | undefined },
  ) {
    let directory = path.dirname(filePath);
    try {
      directory = realDirectorySync(directory);
    } catch {
      /* a directory that cannot be read here fails at the first use */
    }
    const last = storeRootPin(directory);
    this.directory = directory;
    if (store !== undefined && path.dirname(store.filePath) === directory) this.pin = store.pin;
    else this.pin = last?.isCurrentSync() === true ? last : undefined; // this file is opened now, in the directory that is there now
    this.filePath =
      this.pin === undefined ? filePath : path.join(directory, path.basename(filePath));
  }

  /** Throw `StoreFileRefusedError` when the directory was replaced. Called right before a write or a removal, and right after a read. */
  refuseMovedSync(operation: StoreFileRefusedError["operation"]): void {
    if (this.pin === undefined) return;
    refuseReplacedRootSync(this.directory, this.pin, operation);
    if (storeRootPin(this.directory) === this.pin && !this.pin.isCurrentSync())
      throw new StoreFileRefusedError("outside_store_root", operation);
  }
}

const CHECKS = new AsyncLocalStorage<() => void>();

/** Run `write`, a call of `writeFileAtomically`, so that it calls `check` once it holds the directory: a directory that takes the path later gets nothing. */
export function writeChecked(check: () => void, write: () => Promise<void>): Promise<void> {
  return CHECKS.run(check, write);
}

/** Called by `writeFileAtomically` with the directory held, before anything is written. */
export function checkBeforeWrite(): void {
  CHECKS.getStore()?.();
}
