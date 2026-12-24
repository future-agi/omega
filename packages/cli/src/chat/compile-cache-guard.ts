import type { LocalSandbox } from "@omega/core";
import { reachesCompileCache, startCache } from "../compile-cache-folder.js";
import { sandboxCanWrite } from "./omega-folder.js";

/** One question per chat of this process; each answers whether that chat's commands can write Omega's home. */
const chats: (() => boolean)[] = [];

/**
 * Keeps the compile cache (compile-cache-folder.ts) only for chats whose commands cannot write it. The returned function
 * belongs before each command and what it returns after it: that deletes the cache if the command could write it. When the
 * process ends, the cache is deleted if the commands of one of its chats could, and otherwise the folder is made, which the
 * next start fills.
 *
 * A chat's sandbox does not change, so the question is asked once: after the first command, or at the end if the answer
 * counts there. It can take a tenth of a second where the workspace holds Omega's home.
 */
export function guardCompileCache(
  commandsCanWrite: (omegaHome: string) => boolean,
): () => () => void {
  const cache = startCache();
  if (cache === undefined) return () => () => {};
  let answer: boolean | undefined;
  const canWrite = (): boolean => {
    try {
      answer ??= commandsCanWrite(cache.home);
    } catch {
      answer = true;
    }
    return answer;
  };
  if (chats.push(canWrite) === 1) {
    process.once("exit", () => cache.finish(() => chats.some((ask) => ask())));
  }
  return () => {
    if (answer === false) return () => {};
    const ended = cache.started();
    return () => ended(canWrite());
  };
}

/**
 * The same for a second sandbox with rules of its own, which not every chat uses. Its commands count from the first one on:
 * a chat that runs none in it keeps the cache.
 */
export function guardCompileCacheFrom<T extends LocalSandbox>(sandbox: T): T {
  const run = sandbox.run.bind(sandbox);
  let started: (() => () => void) | undefined;
  sandbox.run = async (command) => {
    started ??= guardCompileCache((omegaHome) => sandboxCanWrite(sandbox, [omegaHome]));
    const ended = started();
    try {
      return await run(command);
    } finally {
      ended();
    }
  };
  return sandbox;
}

let writable = false;

/**
 * Belongs where the chat's file tools learn which folders besides the workspace they may write (`/add-dir`), and returns
 * them. Once one of them reaches the cache, the cache counts as written until the chat ends.
 */
export function guardCompileCacheFolders(folders: readonly string[]): readonly string[] {
  const cache = startCache();
  if (cache === undefined || writable) return folders;
  if (folders.some((folder) => reachesCompileCache(folder, cache.home))) {
    writable = true;
    const ended = cache.started();
    process.once("exit", () => ended(true));
  }
  return folders;
}
