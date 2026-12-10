/**
 * The Hub runner preload for LIVE runs: `omega hub run <id> --live <model>` and
 * `omega hub check <id> --live <model> --stamp`. A live run reaches the model vendor on purpose, so
 * there is no network guard here, but it is still entry code running on your machine, so the
 * repository's sign-in guard (scripts/lib/no-sign-in-preload.mjs, unchanged) is installed exactly as
 * for keyless runs: an entry that would open a browser, read the macOS Keychain, or start the real
 * `codex` or `claude` CLI fails instead. Then workspace resolution (resolve.mjs).
 */

import "../lib/no-sign-in-preload.mjs";
import "./resolve.mjs";

globalThis[Symbol.for("omega.hub.runner")] = "live";
