# Terminal-Bench Public-Alpha Promotion

The only promotion receipt is a completed `terminal-bench-release-gate.mjs` receipt that passes trusted verification. Schema validation is diagnostic only: it reports `authenticity: "not-verified"` and `promotionEligible: false`. CI checks schema behavior and forgery rejection; it does not mint or claim a valid benchmark receipt.

Trusted verification requires all of these separately retained inputs:

- the signed public receipt;
- the committed governance public key and key ID;
- the same public key and key ID supplied independently to the verifier; and
- the private evidence manifest and every immutable artifact it binds.

No key embedded only in a receipt is a trust root.

## Governance Bootstrap And Rotation

The committed `terminal-bench-release-governance.json` contains the active generation-1 Ed25519 trust root. Its key ID is `f1a32dcc1cd81d3dbdb1bf16f0fd82193e9c1ec024c8820c6aab6c78ac9447cd`. Campaign preparation still fails closed unless the separately retained owner-only private authority matches that committed public key.

For a future rotation, generate an owner-only candidate outside the repository:

```sh
npm run release:terminal-bench:init-authority -- /trusted/private/terminal-bench-authority
```

This command creates a candidate, not an authorized release key. A reviewed rotation commit must copy only its Ed25519 public key and derived key ID into the fixed governance file, keep `status` set to `active`, increase the generation, and update the pinned governance full-file SHA-256 in `terminal-bench-release-gate.mjs`. The private key must remain outside the repository, receipts, CI, and campaign output.

Rotation follows the same process: create a new candidate, increase the governance generation, review the public key and key ID, update the pinned governance-file hash, and commit those public changes together. An arbitrary `--init-authority` result or caller-supplied verification key cannot override committed governance.

## Immutable Image Policy

The exact ten task tags and full repository digests are committed in `terminal-bench-release-images.lock.json`. Check the pinned file without network access:

```sh
npm run release:terminal-bench:images:check
```

Maintainers can reproduce a remote tag comparison with:

```sh
npm run release:terminal-bench:images:verify-remote
```

Remote inspection is maintenance evidence only and is never a campaign trust input. During a campaign, each locked digest must exist locally, its mutable task tag must resolve to the same image ID and repository digest, container creation uses the locked repository digest, and execution uses the immutable image ID. A poisoned local tag is refused.

The generic TUI command-tool sandbox is independently bound to the committed `model-sandbox.Dockerfile` hash. Before any model call, release preflight rejects a foreign image under its expected tag, performs a fresh no-cache amd64 build, runs the traversal/process isolation canary, and binds the resulting immutable image ID into the batch child. The child may verify and launch only that image ID; every signed trial also binds its runtime hard-isolation receipt.

## Campaign

`npm` commands below are maintenance-only. The two promotion commands must invoke
`terminal-bench-release-clean-env.sh` directly, because the wrapper clears the
environment before the release-gate Node process starts. The wrapper resolves
`env`, `node`, `git`, `pnpm`, `docker`, and `docker-buildx` from its fixed system tool path and
rejects caller-selected `OMEGA_RELEASE_*` executables.

A new detached worktree needs both lockfile-exact bootstrap installs before the
dependency-free clean-environment wrapper can load the gate and its PTY parser:

```sh
pnpm install --frozen-lockfile --ignore-scripts
npm --prefix bench/harnesses/tui-real-simulation/pty-harness ci --ignore-scripts
```

These installs may create ignored `node_modules` state but must not change the
committed tree. The gate still constructs, hashes, and executes a separate
private frozen-lockfile runtime for the campaign.

1. Run the explicit no-spend source and image-lock checks:

   ```sh
   npm run release:terminal-bench:no-spend -- --out /trusted/receipts/terminal-bench-source.json
   ```

2. Run the no-spend gate preflight from a clean committed worktree after governance is active. Preflight performs the complete clean build, private runtime deployment, cap scan, task snapshot, pnpm deploy-state restoration, sanitized local-Docker context creation, fresh model-sandbox build, isolation canary, and post-deployment binding rechecks without invoking the model. Its run directory is a disposable fresh child of a pre-existing, canonical, owner-only release root; it cannot be reused for campaign execution:

   ```sh
   sh terminal-bench-release-clean-env.sh \
     --source-receipt /trusted/receipts/terminal-bench-source.json \
     --run-dir /trusted/runs/preflight/terminal-bench-release-001 \
     --authority-dir /trusted/private/terminal-bench-authority
   ```

3. Run the only spend-bearing command. It performs one fresh official trial for each fixed task:

   ```sh
   sh terminal-bench-release-clean-env.sh --execute \
     --source-receipt /trusted/receipts/terminal-bench-source.json \
     --run-dir /trusted/runs/terminal-bench-release-001 \
     --authority-dir /trusted/private/terminal-bench-authority
   ```

4. Schema-check the receipt for diagnostics:

   ```sh
   npm run release:terminal-bench:check-receipt-schema -- \
     /trusted/runs/terminal-bench-release-001/terminal-bench-release-gate.json
   ```

5. Verify the promotion receipt with separately supplied trust inputs:

   ```sh
   npm run release:terminal-bench:verify-trusted-receipt -- \
     /trusted/runs/terminal-bench-release-001/terminal-bench-release-gate.json \
     --authority-public-key /trusted/public/terminal-bench-release-public-key.pem \
     --trusted-key-id <committed-governance-key-id> \
     --private-evidence /trusted/runs/terminal-bench-release-001/.private/terminal-bench-release-private-evidence.json
   ```

Trusted verification is promotion-eligible only with exactly 10/10 official grader passes and a runtime-observed task that completed more than 16 model turns, a terminal-tool operation longer than 60 seconds, and a provider operation longer than 300 seconds. If the runtime emits no such empirical observations, the signed receipt accurately records that limitation and promotion verification fails.

## Boundaries

The gate rejects source-lock, dataset-root, repository, launcher, credential, inherited binary, release-cap, setup-command, model, provider, and endpoint overrides. In particular, inherited `TUI_SIM_SETUP_COMMANDS` is forbidden even when it appears to select the release model. The gate binds the full clean committed Git tree, complete harness and package subtrees, critical source-file hashes, pinned absolute Node/Git/pnpm/Docker/buildx identities, a fresh private CLI deployment, and private snapshots of verified task material. It rechecks Git, source, tool, launcher, credential, Docker socket, snapshot, and evidence hashes after execution.

Build, deployment, and campaign processes do not clone the parent environment. They receive a minimal gate-constructed environment with PATH derived from the pinned tool directories and private owner-only HOME, temp, XDG, package-manager, and Docker-config roots. The trusted executable set includes the exact `/bin/sh` target and the `sed`, `dirname`, and `uname` helpers required by pnpm package scripts; their bytes and canonical paths are rechecked and receipt-bound with Node, Git, pnpm, Docker, and buildx. The captured Docker CLI bytes are copied into the owner-only process-environment root as a single-link executable, hash-checked before every Docker boundary, and bound into the signed receipt; the batch never relies on a Homebrew or package-manager symlink. Preflight rejects inherited Node preload/search-path controls, dynamic-loader variables, shell startup hooks, Git configuration overrides, npm/pnpm/Corepack overrides, Docker host/context/transport overrides, proxy variables, custom CA variables, and browser snapshot-size overrides without printing their values. It separately inspects the active Docker context, accepts only an owner-only local Unix socket, snapshots only that endpoint into a private context, and pins the exact buildx executable directory. Parent Docker credentials and arbitrary config are never copied. Terminal-Bench release tasks expose no browser tools, and any browser snapshot cap, including the former `8000` accessibility-snapshot override, is rejected rather than silently carried into a child runtime. Deployment also scans the private CLI runtime and refuses the known `8_000` browser-grounding cap, so promotion remains blocked until the compiled runtime is cap-free. Remote Docker daemons, TLS material, proxy, custom context injection, and custom CA operation require a future separately attested policy and fail closed today.

The batch runner preserves exact stdout and stderr bytes as owner-only private artifacts and records their hashes and sizes in the receipt. A deferred or interrupted batch also writes a private terminal result. Public failure receipts expose only safe reason codes and content hashes; setup details remain private. This makes pre-provider failures diagnosable without allowing a deferred run to become promotion evidence.

`pnpm deploy` rewrites `node_modules/.pnpm-workspace-state.json` even when package and store content is unchanged. The gate captures that file before deployment, preserves the post-deploy bytes as an owner-readable evidence artifact, restores the exact pre-deploy bytes and mode, and binds all three digests into the private runtime manifest and signed receipt. The complete dependency and store trees are then rechecked. Any mutation outside that single captured metadata file still fails closed.

Legacy pnpm deployment may also leave hoisted `@omega/*` workspace links pointing back into the private builder. The gate accepts only links at pnpm's exact workspace-hoist path whose target is the matching built package under the bound private source tree. It replaces each accepted link with private copied package bytes, binds every resulting package tree into the runtime manifest and receipt, and then rejects any remaining broken or escaping symlink. Arbitrary external links are never followed or admitted.

Release execution has no token, cost, turn, terminal-tool, provider-operation, harness wall-clock, no-progress, or continuation cap. This claim requires two versioned runtime artifacts: a pre-run configuration witness showing unbounded turns, no provider deadline, and a zero/no-deadline terminal-tool default, followed by a post-run canonical evidence artifact. The post-run artifact must carry every indexed physical provider attempt and terminal-tool operation with direct receipt hashes, plus final observations derived from those ledgers. It must include a direct successful model-visible Terra/OpenAI OAuth/xhigh attempt and exactly one runtime-issued execution proof: either a strict verified alpha receipt or an explicitly unverified isolated-execution attestation. The latter is not a quality claim and can be promoted only when the bound official Terminal-Bench grader passes. Child environment values, requested launch arguments, static composition, and campaign result fields are not route proof. The gate forces every Codex OAuth operation onto a fresh non-pooled HTTP/1 connection and disables low-level transport retries. An ambiguous POST failure therefore fails the official trial instead of replaying hidden model work.

The post-run ABI is `omega-tui-release-runtime-evidence/v4`. It is a deliberate breaking change from `v3`; stale artifacts must be regenerated. Provider receipts now classify main-turn and organ operations without serializing agent IDs, so metacognition and other cognitive calls remain fully accounted without inflating completed main turns. Its exact-TUI execution alternative is `omega-alpha-parity-execution-attestation/v2`, which explicitly distinguishes a verifier that emitted no public requirement-to-check records from partial or wholly unverified requirement evidence. Every such state remains unverified and becomes promotable only when the independently bound official grader passes. Code-worker and managed surfaces remain verified-receipt-only until each binds its own independent grader, and must never reinterpret an attestation as a verified parity receipt.

Private reads use no-follow file descriptors and digest the bytes actually read. The release root must already exist, be canonical and owner-only, and have no group/world-writable ancestor; run and private directories are created exclusively below it and revalidated by ancestry plus device/inode identity. Outputs use no-follow exclusive creation in that boundary. These controls detect mutation at checked read and post-run boundaries; they do not claim to prevent every hostile same-user rename between syscalls. Use an account and output root that are not shared with an untrusted same-UID process.
