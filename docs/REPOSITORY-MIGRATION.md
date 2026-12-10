# Repository Migration to Public Omega

## Publication Gate

Do not make `omega` public until both the working tree and every reachable Git
object have been reviewed for the intended boundary. A file move, delete, squash,
or `.gitignore` rule does not remove its prior contents from Git history. The same
warning applies to branches, tags, release assets, pull-request refs, CI logs,
artifact stores, package registries, caches, forks, and mirrors.

This migration document is a process, not evidence that sanitization or the split
has completed. It does not authorize a public release or a benchmark claim.

## Status Notes

The tree-side rules are enforced by `pnpm check:repository-hygiene`: no internal
working records, personal paths, agent scratch paths, owner credential paths or
personal email addresses in tracked files. A tree check cannot see Git history;
history is handled as described under Publication Gate above.

## Target State

`omega` contains the public runtime, organs and societies, self-improvement, harnesses and
benchmarks, CLI/TUI, providers, schemas, examples, SDKs, and public client
contracts. The private product repository contains the Console, product site, managed server/control
plane, billing/auth/org operations, desktop app, deployment, and proprietary hosted
implementations.

The final graph is one way: the private repository depends on `omega`; `omega` has no
dependency on it.

## Migration Sequence

1. **Freeze the candidate boundary.** Inventory source, package manifests, build
   scripts, tests, fixtures, generated output, documentation, deployment assets,
   CI, and release automation. Assign every item to `omega`, the private repository, or a
   deliberate removal.
2. **Create the private companion repository.** Move private product code and its
   required private history according to the approved ownership inventory. Keep
   an internal mapping from old paths to new owners for review; do not publish
   private implementation details in the public mapping.
3. **Establish public contracts.** Replace shared implementation imports with
   versioned public packages, schemas, or wire contracts. Make the compatibility
   range explicit in the private repository.
4. **Remove reverse dependencies.** Search public source, package metadata,
   scripts, tests, examples, generated files, docs, and CI for private paths,
   service credentials, product-only endpoints, and sibling source imports. A
   public clean clone must build and test without the private repository.
5. **Validate the sibling workflow.** Link a built public package into a local
   private checkout, run focused integration checks there, then verify the
   public repository again without that checkout.
6. **Sanitize history and distribution surfaces.** Rewrite or replace public
   history as required, then audit every reachable ref and external distribution
   surface. Rotate any credential that may have appeared, even if the value is
   removed from the current tree.
7. **Independent review.** Have reviewers who did not perform the move inspect
   the boundary inventory, dependency graph, history scan results, CI/release
   configuration, and public documentation.
8. **Publish only after sign-off.** Make the repository visible only after the
   boundary, sanitization, and ownership reviews are complete. License selection,
   release approval, and benchmark publication are separate decisions.

## History-Sanitization Checklist

Before public access, review all reachable history rather than only `HEAD`:

- Enumerate local and remote branches, tags, release refs, pull-request refs, and
  any mirror or backup that could expose pre-split content.
- Scan commits, blobs, trees, archives, generated artifacts, CI logs, release
  attachments, and package publication inputs for secrets, private URLs, customer
  data, proprietary product code, credentials, signing material, and internal
  operational documentation.
- Use an approved history-rewrite procedure where removal is needed. Verify the
  rewritten object graph, force-update protected/public refs only under the
  approved procedure, and invalidate obsolete clones and caches.
- Rotate or revoke exposed secrets and credentials. History rewriting does not
  make a leaked credential safe.
- Re-run secret scanning and boundary scans on the final public ref and on its
  packed/published artifacts.
- Confirm the repository host, CI, release system, artifact storage, package
  registry, and documentation host do not retain public links to removed material.

Do not rely on a commit message saying "removed", a deleted path, a passing
working-tree scan, or a clean default branch as proof that history is safe.

## Validation Evidence

Record the exact revision and scope for each migration check. At minimum retain
the ownership inventory, public dependency graph, clean-clone build/test result,
private integration result, history/ref inventory, secret-scan result, external
surface review, reviewer approval, and the list of intentionally excluded paths.

Treat a failed or incomplete check as a publication blocker. Do not replace an
unrun live, history, or external-surface audit with a fixture or local smoke test.
