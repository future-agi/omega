/**
 * Release-build defaults: the PostHog ingest key and host, and the release's version. All are empty in source control.
 * Release builds set them through a build define: the CLI bundle and the VS Code bundle pass
 * `define` to esbuild, and `scripts/release/stamp-telemetry-key.mjs` applies the same define to
 * this module's compiled file for the published libraries. The runtime `OMEGA_POSTHOG_KEY` and
 * `OMEGA_POSTHOG_HOST` environment variables always override them.
 */
declare const __OMEGA_BUILD_POSTHOG_KEY__: string | undefined;
declare const __OMEGA_BUILD_POSTHOG_HOST__: string | undefined;
declare const __OMEGA_BUILD_VERSION__: string | undefined;

/** PostHog project ingest key baked in by a release build, or empty. */
export const BUILD_POSTHOG_KEY: string =
  typeof __OMEGA_BUILD_POSTHOG_KEY__ === "string" ? __OMEGA_BUILD_POSTHOG_KEY__.trim() : "";

/** PostHog ingest host baked in by a release build, or empty. */
export const BUILD_POSTHOG_HOST: string =
  typeof __OMEGA_BUILD_POSTHOG_HOST__ === "string" ? __OMEGA_BUILD_POSTHOG_HOST__.trim() : "";

/**
 * Version of the release this build belongs to, or empty. The source holds the version of the last recorded
 * release, so a number written there would be one release behind in every published package.
 */
export const BUILD_OMEGA_VERSION: string =
  typeof __OMEGA_BUILD_VERSION__ === "string" ? __OMEGA_BUILD_VERSION__.trim() : "";
