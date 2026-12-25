# Omega release server contract (self-hosted URL model)

The self-updating bundle (the `curl | sh` installer, and `omega update` for the copy that installer or
the clone's install.sh installed) does not come from a package registry: it pulls prebuilt, **sha256-pinned** artifacts
from a **self-hosted base URL the owner controls**. This document is the exact contract that
server must satisfy, and how the owner "triggers an upgrade" for every client. (The packages
`scripts/release/` builds for a package registry are a separate channel, updated by npm; nothing
here is pushed to a registry.)

> **The release server is one config value**: `releaseServer.baseUrl` in
> [`release/distribution.json`](../../release/distribution.json), empty today: no Future AGI host serves
> releases yet (`releases.futureagi.com`, the intended host, has no DNS record). Set it once that host
> serves this contract.
> [`scripts/release/coordinates.mjs`](../../scripts/release/coordinates.mjs) accepts only an https URL on
> a zone Future AGI holds (`OWNED_ZONES`: `futureagi.com`, delegated to Cloudflare; `futureagi.dev` has no
> NS or SOA record, so anyone could register it, and nothing may default to it).
>
> - The **installer** in the tree (`scripts/install-remote.sh`) has **no default**: run without
>   `--base-url` or `OMEGA_RELEASE_BASE_URL` it stops before any download and says so.
>   `scripts/release/build-release.mjs` writes the configured value into the copy it puts in the
>   release (`<out>/release-server/install.sh`, recorded with its sha256 in `MANIFEST.json`); with the
>   value empty that copy stays unstamped and refuses the same way.
> - **`make-release-manifest.mjs`** defaults `--base-url` to the same value and writes nothing without one.
> - The **CLI** has no default either (`DEFAULT_RELEASE_BASE_URL` is empty in
>   `packages/cli/src/update/release-source.ts`): until the user's environment, `~/.omega/config.json` or
>   the server the release installer recorded beside its install names one, `omega update` makes no
>   request and says so.
>
> Until the value is set, the standalone installer takes `--base-url`, `OMEGA_RELEASE_BASE_URL` or
> `--github` (GitHub Releases). `B` below stands for the release server, with `releases.futureagi.com` as
> the example host.

---

## 1. Layout the server must serve

For a base URL `B` and a channel `C` (default channel: `stable`):

```
B/
  install.sh                       # (optional) a copy of scripts/install-remote.sh for `curl | sh`
  C/
    latest.json                    # the channel HEAD manifest — what `omega update` reads
    <tarball>.tgz                  # the bundle tarball(s) latest.json / version manifests point at
    versions/
      <version>.json               # (optional) pinned manifests for `--version <x>` installs
```

- `latest.json` is the only file `omega update` fetches on the hot path.
- `versions/<version>.json` is fetched by `install-remote.sh --version <x>` for a pinned install.
- Tarballs can live anywhere reachable by an absolute `http(s)` URL — the manifest's `url` field is
  authoritative, so a CDN or signed URL is fine as long as the bytes match `sha256`.

All files should be served over **HTTPS**. The integrity guarantee is the sha256 in the manifest,
not TLS, but TLS prevents trivial manifest tampering in transit.

---

## 2. The `latest.json` manifest contract

```json
{
  "version": "0.2.0",
  "url": "https://releases.futureagi.com/stable/omega-cli-0.2.0.tgz",
  "sha256": "3b1f…64 lowercase hex chars…9ac2",
  "notes": "Optional human-readable release notes.",
  "minNode": 22
}
```

| field      | type              | required | meaning |
|------------|-------------------|----------|---------|
| `version`  | string            | yes      | Release version. Semver-ish: 1–4 dotted numbers + optional `-prerelease` (e.g. `0.2.0`, `1.0.0-rc.1`). Clients compare this to the running version. |
| `url`      | string            | yes      | Absolute `https` URL of the tarball (plain `http` only on 127.0.0.1 or localhost, for tests). May carry a query (signed URLs OK). |
| `sha256`   | string            | yes      | Lowercase hex sha256 (64 chars) of the exact tarball bytes. **The sole integrity gate** — a mismatch aborts the install, nothing is swapped. |
| `notes`    | string            | no       | Release notes; surfaced to the user. |
| `minNode`  | integer ≥ 1       | no       | Minimum Node.js major to RUN this build. A client on older Node refuses the update and tells the user to upgrade Node. |

A `versions/<version>.json` manifest uses the **same shape** (its `version` must equal `<version>`).

Validation is implemented in [`packages/cli/src/update/release-source.ts`](../../packages/cli/src/update/release-source.ts)
(`validateLatestManifest`) — a malformed field produces a clear error and a no-op, never a bad install.

---

## 3. The tarball layout

The tarball is the output of `npm pack` on the standalone bundle
(`packages/cli/dist-bundle/`). Its entries are nested under a single `package/` prefix:

```
package/
  omega-launch.cjs   # bin entry (checks Node version, then imports omega.mjs)
  omega.mjs          # ESM entry chunk
  chunks/*.mjs       # code-split chunks (TUI, browser tools) loaded on demand
  package.json       # thin, no workspace deps, bin.omega = ./omega-launch.cjs
  apply-bundle-swap.sh  # the swap helper `omega update --yes` runs from beside the install
  README.md
```

The bundle is **self-contained**: no runtime dependencies (Playwright is opt-in and external). Both
installers (the release's `curl | sh` installer and the clone's `install.sh`) lay it out the same way,
which is the only layout `omega update --yes` replaces in place:

```
<install dir>/node_modules/@omega/cli/   the extracted package/ (tar --strip-components=1)
<install dir>/node_modules/.bin/omega -> ../@omega/cli/omega-launch.cjs
<install dir>/.omega-install-owner        ownership receipt: omega-cli-install-owner-v1, id=, install=, command=, target=
<install dir>/.omega-release-source       the curl | sh installer only: omega-release-source-v1, base=, channel=
<install dir>/.omega-daily-check          the curl | sh installer, or the user: omega-daily-check-v1, then on or off
<bin dir>/omega -> <install dir>/node_modules/.bin/omega
<bin dir>/.omega-install-link-owner       the same five lines as omega-cli-link-owner-v1
```

`@omega/cli` here is a directory name inside the install, never a package fetched from a registry: the
`@omega/*` names on the public npm registry belong to a third party. A project `omega init` generates
from this bundle depends on and imports the published core library (`@future-agi/omega-core`) at the
bundle's version, decided from the bundle's own manifest (`packages/cli/src/cli-origin.ts`), never from
a `node_modules` the user's directories happen to hold. Running omega still requires **Node.js 22+** on
the user's PATH (`node:sqlite` is a runtime builtin); the launcher refuses older Node with a clear message.

---

## 4. How clients consume it

### `omega update` (bundle / non-git install)
1. Resolve base URL + channel (see below) → `GET B/C/latest.json`.
2. Parse + validate the manifest; compare `version` to the running version (`isNewerVersion`, semver-ish).
3. `omega update --check`: report the remote version and refresh `~/.omega/update-check.json` (the cache
   the startup notice reads). Never downloads.
4. `omega update` (no `--yes`): if newer, print the version and tell the user to re-run with `--yes`.
5. `omega update --yes`: only for an install carrying the ownership receipt (the `curl | sh` installer's
   or the clone install.sh's: `<install dir>/.omega-install-owner` beside `node_modules/@omega/cli`, section
   3; anything else is refused before any request, `packages/cli/src/update/install-owner.ts`), download the tarball, compute its sha256, **verify against
   the manifest** — abort on mismatch — check the staged artifact is the bundle install.sh installs
   (its `@omega/cli` manifest, no registry release identity) at the manifest's `version`, by its
   manifest and by `--version` — abort otherwise — then atomically swap the install via
   [`packages/cli/scripts/apply-bundle-swap.sh`](../../packages/cli/scripts/apply-bundle-swap.sh)
   (extract → prove `--version` → rename old aside → rename new into the same path, so the `omega`
   symlink stays valid). On failure the previous install is restored.
6. After a successful swap the replaced install is kept beside the new one, at
   `<install dir>/node_modules/@omega/.cli.previous` (the helper's optional fourth argument), replacing
   an older kept copy. A path there that is not an Omega install is left alone; the update then stands,
   and `omega update --yes` prints that the copy could not be kept and why.
7. `omega update rollback`: swap the kept install back in after checking it is the same bundle and that
   its `--version` reports its manifest's version (no request to the server). Only the resolver,
   `packages/studio/src/module-scope.ts`, starts that `--version`, and only from the copy kept beside the
   running install. The release it replaces is kept in turn, so a second rollback returns
   ([`packages/cli/src/update/bundle-rollback.ts`](../../packages/cli/src/update/bundle-rollback.ts)).

Decision logic lives in [`packages/cli/src/update/bundle-update.ts`](../../packages/cli/src/update/bundle-update.ts)
(`planBundleUpdate`, `verifyTarballSha`, `performBundleUpdate`) and is fully unit-tested with injected
HTTP + fs seams.

The git-checkout install path is **unchanged** — it still does `git pull --ff-only` + rebuild and never
touches the release server.

### Startup notice
On launch Omega prints an **instant, cached** notice if the last refresh saw a newer version, then (if a
24h refresh is due and `OMEGA_NO_UPDATE_CHECK` is unset) spawns a **detached** `omega update --check` so
the cache is fresh next launch. Startup never blocks on the network. Opt out with `OMEGA_NO_UPDATE_CHECK=1`.
The refresh only ever asks a server the user named (`OMEGA_RELEASE_BASE_URL` or `releaseBaseUrl` in
`~/.omega/config.json`); with none named, a bundle install spawns nothing at launch, with one exception:

**The daily check of a `curl | sh` copy.** Launching such a copy contacts the server the installer recorded
(section 5) only when its daily check is on, or when the user turned automatic updates on
(`OMEGA_AUTO_UPDATE=1`, or `"autoUpdate": true` in `~/.omega/config.json`).
- The installer turns the check on for a new copy, prints that it did, and prints the command that turns it
  off. It leaves it off with `--no-daily-check`, when the copy it replaces had it off, and when one of the
  switches below is set while it runs.
- A copy that an earlier installer made has no choice recorded. It stays silent. `omega update` on it prints
  one line that offers the check.
- `omega update --daily-check on` and `omega update --daily-check off` change it. Off also stops the refresh
  from a server the user named.
- The check is one request for the version (`latest.json`, or `SHA256SUMS.txt` on GitHub; with
  `OMEGA_RELEASE_PUBLIC_KEY` also its signature), at most once in 24 hours for one Omega home, however many
  windows are open. A check that fails does not use up the day: the next one may start after one hour. It
  downloads nothing and installs nothing; the chat names the command that does.
- It never runs without a terminal, in CI, or with `OMEGA_NO_UPDATE_CHECK`, `OMEGA_OFFLINE=1`,
  `OMEGA_NO_AUTO_UPDATE=1`, `OMEGA_AUTO_UPDATE=0` or `"autoUpdate": false`.

The recorded server is also used when the user runs `omega update --check` or `omega update --yes`
(`maybeShowUpdateNotice` in `packages/cli/src/update/update-command.ts` and
`packages/cli/src/update/daily-check.ts`; tested in `update.test.ts`, `daily-check.test.ts` and
`installer-release-source.test.ts`).

### `curl | sh` install
[`scripts/install-remote.sh`](../../scripts/install-remote.sh) — detects OS/arch, resolves the base URL,
downloads `latest.json` (or `versions/<version>.json` with `--version`), downloads + sha256-verifies the
tarball, lays it out as section 3 shows (both receipts, and the server and channel it used in
`.omega-release-source`), and links `omega` into `~/.local/bin` (honors `OMEGA_BIN_DIR` /
`OMEGA_INSTALL_DIR`). It replaces only an install directory with an ownership receipt for that directory
(or the layout earlier versions of the script wrote) and a command link that points at it; anything else
is refused before it changes a file. No clone, no Node/pnpm build required to install — only
`curl`/`wget`, `tar`, and a sha256 tool. The copy it installs updates itself with `omega update --yes`
from the recorded server, and the clone's `install.sh uninstall` removes it.
`scripts/release/release-installer-proof.mjs` drives exactly this path from a release build.

```sh
curl -fsSL B/install.sh | sh                          # the stamped copy from <out>/release-server/
curl -fsSL B/install.sh | sh -s -- --version 0.2.0
OMEGA_RELEASE_BASE_URL=https://my.host sh scripts/install-remote.sh   # the unstamped in-tree copy
```

The base URL must be `https` (plain `http` only on 127.0.0.1 or localhost); so must the manifest's `url`.

---

## 5. Configuring the base URL

- **CLI** (`omega update`): env `OMEGA_RELEASE_BASE_URL` / `OMEGA_RELEASE_CHANNEL` > per-user
  `~/.omega/config.json` > the server the `curl | sh` installer recorded in
  `<install dir>/.omega-release-source` (read only beside an install whose ownership receipt
  `installOwnerVerdict` accepts, and only an https or loopback URL) > **none** (no request is made, and
  the command says how to set one):

  ```json
  { "releaseBaseUrl": "https://releases.futureagi.com", "releaseChannel": "stable" }
  ```

  An invalid value at any level is skipped (falls through to the next source), so a typo can't strand a user.
- **Installer** (`install-remote.sh`): `--base-url` > env `OMEGA_RELEASE_BASE_URL` > the value the
  release build stamped (`releaseServer.baseUrl`) > **none**: the in-tree copy, or a release built with
  the value empty, stops before any download with "no release server is configured".

---

## 6. Publishing a release ("triggering an upgrade")

The owner rolls out a new version by publishing a tarball + a new `latest.json`. Clients pick it up on
the next `omega update` / `omega update --check` / startup refresh — there is no push; clients pull.

```sh
# 1. Build the standalone bundle (stamp the release version).
OMEGA_RELEASE_VERSION=0.2.0 pnpm --filter @omega/cli build
OMEGA_RELEASE_VERSION=0.2.0 pnpm --filter @omega/cli bundle

# 2. Pack the bundle into a tarball.
( cd packages/cli/dist-bundle && npm pack )      # → omega-cli-0.2.0.tgz

# 3. Generate latest.json (computes the sha256 for you).
node scripts/make-release-manifest.mjs \
  --tarball packages/cli/dist-bundle/omega-cli-0.2.0.tgz \
  --version 0.2.0 \
  --base-url https://releases.futureagi.com \
  --channel stable \
  --min-node 22 \
  --notes "What changed in 0.2.0" \
  --out packages/cli/dist-bundle/latest.json

# 4. Upload to the server, laid out per section 1:
#      B/stable/omega-cli-0.2.0.tgz
#      B/stable/latest.json                 (points at that tarball)
#      B/stable/versions/0.2.0.json          (optional pinned copy)
```

`--url` overrides the derived tarball URL when the tarball lives on a CDN or behind a signed URL. Omit
`--out` to print the manifest to stdout.

### Rollback / channels
- **Rollback**: re-publish `latest.json` pointing `version`/`url`/`sha256` back at the prior tarball (keep
  the old `.tgz` on the server). Clients see the older version as "newer than nothing changed" only if their
  running version is lower; to force a specific build, users run `install-remote.sh --version <x>`.
- **Client rollback**: a client that updated with `omega update --yes` can also go back one update on its own
  with `omega update rollback`. Both installers replace the whole install directory, so a re-install drops
  the copy an earlier update kept. A rollback never brings back a release older than the reinstall.
- **Client rollback proof**: `scripts/release/installer-update-proof.mjs` installs the built bundle with the
  real `install.sh` (its `OMEGA_INSTALL_TEST_BUNDLE_DIR` seam). It then runs `omega update --yes`,
  `omega update rollback` and a second rollback against a release server on 127.0.0.1 that serves only
  `latest.json` and the newer version's tarball URL. Four user files it plants (in the install directory, beside
  the CLI, next to the command and in the working directory) must keep their type, mode and sha256 through the
  swap and both rollbacks. Then `install.sh uninstall` must remove the kept copy. The release dry run runs it.
- **Client rollback in CI**: `ci.yml`'s `cli-bundle-update` job, a required check, builds the bundle with
  `bundle.mjs` and runs that proof on every push to main and every manual run. On a pull request or merge
  group, the job does so when the change touches a path `scripts/ci/cli-bundle-update-scope.mjs` lists: a
  workspace package the bundle inlines, an installer, `scripts/release/`, the scope script, or the CI, release
  or publish workflow.
- **Channels**: serve additional channels (`beta`, `nightly`) as sibling directories. Users select one with
  `OMEGA_RELEASE_CHANNEL` or `--channel`.

---

## 7. Security notes

- **sha256 is the trust anchor.** The release server is unauthenticated (public builds); the client refuses
  any tarball whose bytes don't match the published digest. Publish the digest from the same bytes you upload
  (the generator guarantees this).
- Serve over HTTPS to prevent manifest tampering in transit.
- The swap proves `omega --version` on the staged artifact before committing, and only ever replaces a
  directory that already looks like an Omega bundle — a mis-computed path cannot clobber unrelated files.
- No secrets are involved anywhere in this flow; nothing is written to the credential store.
