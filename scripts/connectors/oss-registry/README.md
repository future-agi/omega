# OSS connector registry generator

Generates two modules from Future AGI's shared connector catalog, so the SDK's MCP server catalog
and the terminal agent's `/connect` recipes come from one source:

| Output | Export | Re-exported by |
| --- | --- | --- |
| `packages/core/src/mcp-registry-catalog.generated.ts` | `MCP_SERVER_CATALOG` | `packages/core/src/mcp-registry.ts` |
| `packages/cli/src/chat/connector-recipes.generated.ts` | `CONNECTOR_CATALOG`, `WITHDRAWN_CONNECTORS` | `packages/cli/src/chat/connectors.ts` |

Never edit them by hand. `pnpm docs:generated-check` (CI) runs this directory's tests and fails when
either module, or a docs page that lists them, is stale.

## Inputs

- `bundle/<slot>/catalog.json`: the bundle (`connector-catalog-bundle/v1`), copied from the gateway's
  `agentcc-gateway/catalog/connectors/dist/`.
- `bundle/<slot>/oss-registry.json`: its OSS emit (`connector-oss-registry/v1`), the public subset
  OSS takes: vendor MCP servers over HTTP and vendor local servers over stdio.
- `pins.json`: for each copied file, where it came from, the bundle version and sha256 it belongs
  to, and its own sha256. `inputs.mjs` refuses a copy that differs from its pin, a bundle whose
  records do not hash to its stated sha256, and an emit written from another bundle.
- `overlay.json`, reviewed by hand: the catalog servers the shared catalog does not carry yet, the
  recipe presentation (label, category, setup note), recipe exclusions, the recipes withdrawn by
  the publisher policy, and `oauthEndpoints`, what each vendor's docs say about the parts of an
  OAuth sign-in that no catalog record states (see "Vendor statements" below).
- `registry-deny.json`, reviewed by hand: servers the emit still lists that OSS must not list
  (not connectable), each with its rule, reason, source and the date it was read (see "Only
  servers OSS can sign in to" below).

Two slots are pinned. `current` is the generation the committed modules come from: bundle
2026.11.16.1. `golden` is the gateway's reference catalog (its example bundle), which pins every
format; the tests run the generator against it, with the overlay as it matched that bundle (no `notion`
recipe exclusion; `github-remote`, `linear` and `notion` locked to `oauth`). The deny list applies to
`current` only.

`github-remote`, `linear` and `notion` sign in with a token: a GitHub personal access token, a Linear
API key and a Notion MCP token (made by a workspace owner with New MCP token), respectively.
`omega mcp login` cannot complete their OAuth sign-in, so on 2026-11-16 their kept entries changed
`auth` from `oauth` to `api_key`. The `/connect notion` recipe stays Notion's local server with an
integration token, so the hosted `notion` server is in `recipeExclusions`.

## Rules

- **The emit's listed servers (`eligibility.mjs`).** It re-states the gateway's `EligibleForOSS`,
  `OSSLeftOutReason` and `OSSListed`: ids are computed as
  before (x-omega.ossId, else the app id, then `<app>-<provider>`), then every server whose
  provider has `auth.kind === "oauth2"` and a non-empty `auth.oauth2.registration` without
  `preregistered` is left out (rule `oauth_client_self_registration_only`). From bundle version
  `2026.10.22.2`, the emit next leaves out `oauth2` or `mcp_oauth` providers whose
  `x-omega.publicClient.supported` is not exactly true (rule `oauth_public_client_not_proven`).
  Earlier generations use only the first rule; versions are compared numerically by component.
  Malformed supplied versions are errors. A left-out server keeps
  its id, so no listed id moves. `joinRegistry` fails unless the listed ids equal the emit in set
  and order.
- **Only servers OSS can sign in to (`connectable.mjs`).** `MCP_SERVER_CATALOG`
  and the recipes leave out: a server the emit leaves out (its id stays reserved); a server
  `registry-deny.json` names; and a server none of whose records gives the CLI a way in (the
  sign-in gate below, the same rule a recipe uses). The overlay's entry for such an id is never
  listed in its place, and neither is an overlay http server the bundle does not carry (nothing
  records how to sign in to it). The generated module's header lists every server left out, with
  its reason. A recipe `from` such a server is withdrawn with that reason.
- **The deny list.** Each entry must name a server the current emit lists: when a take finds the
  emit no longer lists one, generation fails and says to delete that entry, so the list only ever
  holds servers the gateway has not dropped yet. The preferred fix is upstream (a public-client fact
  in the catalog data the gateway's build rule reads, or `x-omega.oss: "exclude"`); the deny list
  is the stop-gap until then. Each entry also says, in the generated header, whether the sign-in
  gate alone would have listed the server (supabase and neon record a bearer key).
- **Kept ids.** Of the 15 ids `MCP_SERVER_CATALOG` had before the shared catalog, those it still
  lists keep their place and their transport, command, args, URL, auth, hosting and trust. An id
  the bundle carries takes the bundle's entry field for field; when that would change one of those
  values, generation fails (`catalog.mjs`). `linear` and `notion` now use their bundle entries;
  `sentry-remote` remains absent while the emit leaves it out, and its overlay entry only keeps its
  place and lock for when it comes back. `testdata/legacy-2afe4a0cc.json` records both catalogs as
  they were, and the tests compare against it.
- **Publishers (the community-package policy).** Open data names only servers published by the vendor, by
  Future AGI, or maintained by the MCP project as reference servers. A community package, a partner
  provider or an archived reference server is never listed; a user adds one as their own entry
  (`omega mcp add`) or an operator passes it in `allowlist`. Every overlay server and inline recipe
  carries an `https` source proving its publisher.
- **Recipes.** A recipe for a catalog server reuses that server's command or URL. Every other server
  in the public subset becomes a recipe derived from its records: env names from a stdio server's
  `transport.env`, a bearer key read from `<ID>_API_KEY`, and, for OAuth, the exact
  `omega mcp add … --oauth-client-id … --oauth-redirect …` command with the endpoints and scopes the
  bundle records. A server a recipe cannot describe honestly is skipped, with its reason in the
  generated module's header.
- **Every record of a server (`server-records.mjs`).** The public subset emits one provider per
  server, but the catalog can record several ways into the same URL (a self-registering OAuth
  record, an OAuth app you register with the vendor, a bearer key), from one app or several. A
  provider's `x-omega.oss: exclude` only keeps it from being emitted as a server of its own, so an
  http recipe that signs in reads every vendor MCP record at its server's URL (allowed publisher,
  not sunset): the emitted one first, then the same app's in provider order, then other apps'. It
  takes the first one the CLI can complete, preferring the kind an overlay recipe names in `auth`.
  A server none of whose records works gets no recipe, and its reason holds for all of them: each
  record's reason speaks only for that record ("its OAuth sign-in accepts only …"), never for the
  server, and several different reasons are listed together.
- **OAuth sign-in (`sign-in.mjs`).** `omega mcp login` signs in only as a public client the user
  registers with the vendor (PKCE, no client secret, a pinned loopback redirect,
  `OAUTH_REDIRECT_URI`). A record gives an OAuth recipe only when `oauth2.registration` includes
  `preregistered`, `oauth2.pkce` is true and both endpoints are recorded. A server with no usable
  record is skipped (derived) or withdrawn with reason `sign-in` and the records' reason as `detail`
  (overlay), which `/connect` and the docs show; the generated module's header and withdrawn list
  name them. A publisher withdrawal whose app's vendor server the bundle now carries but whose records the
  CLI cannot use (Slack's, say) becomes a `sign-in` withdrawal with that reason, never a silent skip
  that leaves the old publisher reason standing. The overlay cannot write an OAuth setup note, an inline
  OAuth recipe, or a `requiresEnv` for an http recipe that signs in; generation fails if it tries. When
  `omega mcp login` learns dynamic client registration or client ID metadata documents
  (packages/cli/src/chat/mcp-oauth.ts), `oauthSignInGap` is the one place to widen: the next
  generate brings back the recipes withdrawn or skipped for sign-in.
- **Vendor statements (`vendor-oauth.mjs`).** `omega mcp login` sends three things no record states
  a vendor accepts: the scopes joined by one space (`buildMcpAuthorizeUrl`), the loopback redirect
  `OAUTH_REDIRECT_URI`, and no client secret. A record passes only when `overlay.json`
  `oauthEndpoints` has, for its exact `authorizeUrl`, the vendor's statement of each: `scopeSeparator`
  `" "` (needed only for two scopes or more), `loopbackRedirect` true and `publicClient` true, each with
  an https `source` on the vendor's docs, the vendor's words in `quote`, and the date read in
  `checked`. A missing statement withholds the sign-in ("Omega has no statement from its vendor …");
  a contrary one gives the reason (Linear and Slack take scopes comma-separated; Close's OAuth apps
  take only an https redirect). This was added after a Linear recipe stated a sign-in
  whose scopes Linear's authorize endpoint would refuse. `vendor-oauth.test.mjs` fails if
  `mcp-oauth.ts` stops joining scopes with a space or starts sending a secret; then revisit `FACTS`.
- **Registry namespace.** `namespace.mjs` holds the MCP Registry namespace (the company's reverse-DNS) in one
  constant; no other file spells it. Inputs that name a Future AGI server under another
  reverse-DNS spelling fail. Other publishers' registry names are theirs and are not checked.
- **Open data.** No client id, secret or price is in any file here; client credentials stay in each
  user's environment.

## Take a new bundle (one command, then the tests)

When the gateway program publishes a generation (its version and bundle sha256 are appended to the
connectors coordination record), run from the repository root:

```bash
node scripts/connectors/oss-registry/take-bundle.mjs \
  --version <YYYY.MM.DD.N> --bundle-sha256 <hex> \
  --git <path to a future-agi checkout> --ref <commit>
pnpm docs:generated-check
```

`--git` reads the two files with `git show <ref>:agentcc-gateway/catalog/connectors/dist/…`, so the
gateway checkout is never written; `--dir <copy of dist>` reads a directory instead. The take
checks the files against the published version and sha256, runs the full generation on a scratch
copy, and writes nothing unless everything passes. Then it copies the files into `bundle/current/`,
updates `pins.json`, rewrites both modules and reruns the docs generators that list them
(`scripts/docs/generators/mcp-catalog.mjs`, `connector-recipes.mjs`, `claims.mjs`, and
`scripts/docs/generate-env-reference.mjs`) and the
catalog-size claim on the MCP page. Commit `pins.json`, `bundle/current/`, the two modules and the
docs pages it changed.

A take that adds a recipe whose key variable is new (a derived `<ID>_API_KEY`, say) also changes
the env reference (`docs/public-docs/reference/env.md`), which the take regenerates. Give the new
variable a description in `scripts/docs/env-descriptions.json` (otherwise it is listed as
undocumented), rerun `node scripts/docs/generate-env-reference.mjs`, and record the citations the
page now makes with `node scripts/check-public-docs.mjs --update-lock --paths docs/public-docs/reference/env.md`.
Bundle 2026.10.20.1 did this for `STRIPE_API_KEY`.

A take that adds an OAuth record at an authorize endpoint `oauthEndpoints` does not list gives that
server no OAuth recipe (the generated header says why). To offer it, read the vendor's OAuth docs,
add an `oauthEndpoints` entry with each statement's source, words and date, and rerun
`node scripts/connectors/oss-registry/generate.mjs`.

When generation fails, the message names the rule: a kept id whose behaviour would change, a
publisher the policy does not allow, a recipe id used twice (map the server with `from` or add it to
`recipeExclusions` in `overlay.json`), a recipe exclusion for a server the catalog does not list, a
deny entry for a server the emit no longer lists (delete it from `registry-deny.json`), or an emit
format this generator does not know.

A community or partner publisher in the OSS emit is never listed, and there is no overlay switch
that lets one through: the bundle is open data, where the policy allows no community package. The fix is
on the gateway side (exclude that provider from OSS with `x-omega.oss: "exclude"`), then take the
new generation. `reference` (a maintained MCP-project server) is not a value the manifest's
`publisher` enum has: it exists only in `overlay.json`, for the kept reference servers.

`--slot golden` takes new reference goldens the same way (it rewrites no module).

## Regenerate without a new bundle

```bash
node scripts/connectors/oss-registry/generate.mjs          # after editing overlay.json
node scripts/connectors/oss-registry/generate.mjs --check  # what CI runs
```
