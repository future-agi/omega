// Workspace packages that are internal: built, tested and bundled in this repository, but never
// published and never documented on a public page.
//
// Every workspace package is `"private": true`, so that flag hides nothing. What keeps a package
// internal is that it is absent from release/distribution.json (`ship`), release/version-policy.json
// and release/export-stability.json, that no shipped library imports it (staging refuses a published
// file that imports an unshipped `@omega/*` name), and that the docs generators, which otherwise cover
// every `packages/<dir>`, skip it. This list is what they skip; scripts/release/internal-packages.test.mjs
// checks the rest.
//
// @omega/managed-client holds the typed HTTP client for a hosted Omega server, which used to be part of
// @omega/sdk. Its one caller is the managed terminal UI, and the CLI bundle inlines it. The platform's
// public client is the Future AGI SDK, not part of Omega.

export const INTERNAL_PACKAGES = Object.freeze([
  Object.freeze({ dir: "managed-client", name: "@omega/managed-client" }),
  // The agent bridge (ANY-HARNESS-r2 P1): inlined into the CLI bundle through @omega/studio; its public contract is the
  // omega-bridge/1 HTTP protocol (docs/public-docs/deploy/any-language.md), not this package. bridge-runtime-node is
  // P3's seam: a manifest only until P3 fills it.
  Object.freeze({ dir: "studio-adapter-bridge", name: "@omega/studio-adapter-bridge" }),
  Object.freeze({ dir: "bridge-runtime-node", name: "@omega/bridge-runtime-node" })
]);

/** `packages/<dir>` names of the internal packages. */
export const INTERNAL_PACKAGE_DIRS = Object.freeze(INTERNAL_PACKAGES.map((entry) => entry.dir));

/** Workspace names of the internal packages. */
export const INTERNAL_PACKAGE_NAMES = Object.freeze(INTERNAL_PACKAGES.map((entry) => entry.name));

/** True for the `packages/<dir>` directory name of an internal package. */
export function isInternalPackageDir(dir) {
  return INTERNAL_PACKAGE_DIRS.includes(dir);
}

/** True for a repository-relative path inside an internal package (`packages/<dir>/...`). */
export function isInInternalPackage(relative) {
  const [root, dir] = relative.split("/");
  return root === "packages" && dir !== undefined && isInternalPackageDir(dir);
}
