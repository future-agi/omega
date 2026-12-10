/**
 * Loaded by the snippet runner before every test file (`node --import tsx --import <this> --test`).
 *
 * 1. Registers the resolve hook of `workspace-resolve.mjs`, so `@omega/sdk` and the other workspace
 *    packages the repo root does not link resolve to their built `dist/` files.
 * 2. Installs the network guard, so a test that reaches past loopback fails instead of calling a
 *    vendor.
 * 3. Installs the sign-in guard (scripts/lib/no-sign-in-preload.mjs), so a test that would open a
 *    browser, prompt for the macOS Keychain, or start the real `codex` or `claude` CLI fails instead.
 *    Node processes the test starts load the guard through NODE_OPTIONS and report back to it.
 * 4. Marks the process, so `_shared/runner.test.ts` can check that tests really run through the
 *    runner.
 */

import { randomBytes } from "node:crypto";
import * as nodeModule from "node:module";
import "../../../scripts/lib/no-sign-in-preload.mjs";
import { installNetworkGuard } from "./no-network.ts";
// @ts-expect-error: plain JavaScript on purpose (see its header), with no declaration file.
import { resolveSync } from "./workspace-resolve.mjs";

// `module.registerHooks` runs the hook in-thread; `module.register` is deprecated from Node 26
// (DEP0205) and is kept only for a Node that has no `registerHooks`.
if (typeof nodeModule.registerHooks === "function") nodeModule.registerHooks({ resolve: resolveSync });
else nodeModule.register("./workspace-resolve.mjs", import.meta.url);
// A live test may be pointed at one real server on purpose: the host of OMEGA_TEST_LIVEKIT_URL, or
// the hosts OMEGA_TEST_ALLOW_HOSTS lists (comma-separated names), is let through. Nothing else is.
const allowHosts = [
  ...(process.env.OMEGA_TEST_ALLOW_HOSTS ?? "").split(",").map((host) => host.trim()).filter(Boolean),
  ...liveKitHost()
];
installNetworkGuard({ allowHosts });
// The snippets show one attempt per model call, so they run with the default rate-limit retry off. A snippet
// that demonstrates the retry passes `retry: { ... }` itself, which wins over this.
process.env.OMEGA_MODEL_RETRY ??= "off";
// The run, session and approval stores are encrypted at rest. One random key per test file, inherited by the
// processes it starts (some with their own HOME), so they all open the same stores and no snippet writes a key
// to the real Omega home. A snippet that shows the per-user key file sets its own OMEGA_HOME and drops this.
process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");
(globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.snippetRunner")] = true;

function liveKitHost(): string[] {
  try {
    return process.env.OMEGA_TEST_LIVEKIT_URL ? [new URL(process.env.OMEGA_TEST_LIVEKIT_URL).hostname] : [];
  } catch {
    return [];
  }
}
