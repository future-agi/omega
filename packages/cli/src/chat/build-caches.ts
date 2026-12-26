/**
 * Where the commands of a chat keep the caches of build tools: one folder per project, in the cache folder of the person's
 * account (`sandbox-build-caches.ts` in core says which tools and why). It is not in Omega's own folder: that one holds keys, and
 * no command may enter it.
 */

// The code stands in sandbox-policy.ts, which every start loads anyway: one file less to load.
export {
  buildCachesFolder,
  buildCachesOfChat,
  buildCachesOfProject,
  projectOfCopy,
  withBuildCaches,
} from "./sandbox-policy.js";
