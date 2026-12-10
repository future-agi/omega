# No-manifest Node discovery

A project containing ordinary `.js`, `.mjs`, `.ts` or `.mts` modules can be discovered by checkout-built Omega without an `omega.studio.json` file. Candidate discovery reads file metadata only. The installed Node child selects supported framework adapters and imports the project; a candidate file alone does not establish a runnable agent.

Explicit manifests and native init JSON retain precedence. `langgraph.json` remains an import-only configuration rather than an automatic activation trigger. Mixed Python/Node projects retain Python-first discovery; select Node with an explicit bridge command when both languages have eligible sources. Common dependency, build, test and hidden directories, symlinks, declaration files and test/spec modules are excluded. CommonJS remains explicit-only.

The first automatic child starts with the OS/control baseline, not the developer's full environment. Omega validates the child's requested `requiredEnv` and `optionalEnv` names, registers selected values for masking, waits for acknowledgement, and restarts that same child at most once. Missing required values or changed declarations refuse activation. Local development selects requested values from the developer's process environment; deployed applications select from their configured deployment environment and image baseline. Reserved `FI_`, `OMEGA_`, `PYTHON*` and `NODE_` names are not forwarded by automatic Node discovery. Explicit bridge declarations retain their existing behavior.

This folder is an authored acceptance fixture, not an unchanged upstream quickstart. It exports a genuine Mastra `Agent`, pins `@mastra/core` and `zod`, and substitutes only the native model. Its responses derive markers from the model's actual prompt. A per-process call counter distinguishes the first invocation from later turns. The process-local outbound-network guard is diagnostic protection, not OS isolation.

On a prepared cloud Docker VM, build the checkout CLI and public SDK, then run:

```sh
node packages/studio/scripts/node-discovery-acceptance.mjs \
  --server-root "$PWD" --out "$PWD/.omega/node-discovery-report.json"
```

The output path must be fresh and its parent must exist. The driver creates an isolated project under `.omega`, generates its production lockfile without lifecycle scripts, and lets the existing deployment stage perform its frozen dependency install. It creates no Omega or LangGraph manifest and supplies no entry, framework or bridge-command override. It checks one ready entry and health, two successful turns in one thread, and a fresh-thread negative control through the public SDK. It also checks installed image bytes and dependency versions, source preservation and scoped teardown. A report is evidence only after the driver actually completes successfully.

Two-turn retention here is caller-mediated replay, not native SDK persistence. No live provider, standalone CLI, cancellation/forget, P4 integration or user-project TypeScript compilation is qualified by this fixture. Framework projects needing compilation still require a separate build stage; runtime type stripping does not replace it.
