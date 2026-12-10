# TypeScript SDK publishing

This release includes the TypeScript SDK facade in `packages/sdk` and its runtime dependencies. The Future AGI platform SDK is a different product and is not changed by this release.

## Names and package boundaries

The checkout keeps its `@omega/*` workspace names. Those npm coordinates are held by third parties and must not become consumer dependencies. `scripts/release/coordinates.mjs` maps release packages from `release/distribution.json` at pack time; do not rename workspace imports by hand.

## Packaging and qualification

The manual rehearsal in `.github/workflows/release.yml` builds the engine and SDK facade, runs the TypeScript SDK tests, and packs and lints the SDK. Its separate install-proof job stages the release and exercises installation from a private registry. It cannot publish publicly.

Before considering publication, qualify the exact release tree: build the packages, run the SDK and release tests, inspect the staged package boundaries, and complete the install proof. A source change is not evidence that those checks have passed. See [Release packaging](../../scripts/release/README.md) for the commands and receipt contract.

## Owner-gated publication

`.github/workflows/publish.yml` accepts npm only. It builds the release without a registry credential, creates a digest-checked publish plan, and waits for the protected `npm-publish` environment. The guard requires the canonical public repository and matching release tag; the publish job verifies the owner's approval before using trusted publishing and provenance.

Publish only the npm artifacts listed in the verified publish plan. The remaining setup and approval requirements are in [CI security](CI-SECURITY.md#the-owner-approved-publish).
