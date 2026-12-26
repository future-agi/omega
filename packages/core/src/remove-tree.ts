/**
 * @module remove-tree
 *
 * Deletes a folder with everything in it, and only that.
 *
 * - **Linux**: every folder is opened, and what is in it is named by the open folder (`/proc/self/fd/<n>`).
 * - **macOS**: `/bin/rm`, which goes from folder to folder too. Linux without `/proc` has nothing better.
 * - **Windows**: Node's `rm`.
 *
 * Another disk that is mounted in the folder is left alone. What cannot be deleted stays, everything else goes, and the caller is
 * told. It is not tried again and again.
 *
 * The code stands in sandbox-orphan-reap.ts, which every start loads anyway: one file less.
 */
export { removeTree, removeTreeSync } from "./sandbox-orphan-reap.js";
