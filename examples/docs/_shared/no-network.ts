/**
 * The network guard for docs snippet tests: a snippet test may talk to loopback, and nothing else.
 *
 * Moved to `@omega/core/testing` (`installNetworkGuard`). This file re-exports it, so a process has one
 * `NetworkBlockedError` class whichever path a test imports it from. The snippet runner
 * (`scripts/docs/run-snippets.mjs`) installs the guard through `preload.ts` before any test module
 * loads, and `replay-fetch.ts` installs it on import. Installing it twice is a no-op.
 */

export { installNetworkGuard, isLoopbackHost, NetworkBlockedError, networkGuardInstalled } from "@omega/core/testing";
