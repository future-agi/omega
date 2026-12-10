# Node runtime checkout images

Build the Node runtime with `pnpm --filter @omega/bridge-runtime-node build`. The package emits JavaScript under `dist`, including TypeScript adapters converted without importing or executing them. Relative imports must use their emitted JavaScript extensions. The builder excludes declarations, tests, fixtures and documentation, rejects symlinks, and refuses colliding output paths.

The Studio bridge package has a production dependency on this package. Its build retains the Python runtime and copies the built Node runtime to `dist/node_runtime`. A checkout-built serve image therefore includes the Node runtime in the staged production dependency closure.

Checkout images use runtime contract 6 and Node 22.18 or newer. They contain a root-owned `omega-bridge-node` launcher, run as the unprivileged `node` user, and smoke-test the compiled registry import without starting a server. A checkout bridge deployment refreshes an older runtime image; a caller-named incompatible image requires an explicit rebuild. Ordinary non-bridge projects retain their earlier minimum contract.

An explicit project manifest can select the installed launcher with `bridge.command` set to `["omega-bridge-node", "agent.mjs:invoke"]`. The exported callable receives the complete bridge request and returns JSON or a promise of JSON. Two-turn retention in the accompanying deployment proof uses caller-mediated replay history, not native SDK persistence.

This packaging change does not compile the user's project, install development-only dependencies, or enable no-manifest discovery. The existing Node dependency stage still requires a compatible production dependency lockfile. Framework quickstarts requiring a project build, including TypeScript whose ordinary imports name type-only symbols, need a separate build-stage integration; runtime type stripping is not a substitute.

Shipping this Node runtime in the standalone CLI needs a separate reviewed load-site classification, and its bundle carries none. A package-source image carries contract 7 for managed serving without the Node bridge child, and a checkout deploy that needs contract 6 rebuilds such an image. Checkout-image success must not be represented as standalone, no-manifest, real-framework, native-state or live-provider acceptance.
