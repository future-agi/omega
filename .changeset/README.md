# Changesets

One Markdown file here per change to what Omega publishes. A pull request that changes an API report
(`api-reports/`) must add one; the version-policy workflow fails it otherwise. The release dry-run
reads every file here to plan the next version, and a release deletes the files it ships.

```text
---
"@omega/core": minor
---

Added: `createOmega` takes `toolTimeoutMs`, a time limit for every tool call of the app.
```

- **Front matter:** one `"<package>": patch | minor | major` line per package the change touches, by
  workspace name. A changeset may name the published libraries listed in `release/distribution.json` and the CLI (`@omega/cli`), and a
  package the change stops publishing: dropping it is the change the changeset announces.
- **First paragraph:** the changelog section, then a colon, then what changed: `Breaking:`, `Added:`,
  `Changed:`, `Deprecated:`, `Fixed:`, `Security:` or `Docs:`.
- **Breaking:** exactly the changesets that bump `major`: a break of a stable item. They need an
  `Upgrade:` paragraph that says what a user changes. A break of an evolving item is `Changed:`, and
  needs the same `Upgrade:` paragraph; the gate asks for it.
- **The bump:** a removed or changed stable item, a removed or renamed stable entry point, or a new
  required field of a stable interface or of an object a stable function takes, needs `major`; any
  other API change needs at least `minor`; a patch changes no API. The tier of each entry point is in
  `release/export-stability.json`; an entry point dropped from it is judged at the tier it had.
- **Compatible changes:** when a report shows a stable item as changed but every existing caller still
  works (a parameter that became optional, a widened type), add
  `<!-- api-compatible: @omega/<package>[/<entry>]#<Name>[.<member path>] - <why it stays compatible> -->`.
  The check asks for a minor for a stable item instead of a major, and no `Upgrade:` paragraph for an
  evolving one. A note covers exactly the item it names: `#<Name>` covers that declaration's own text
  (its signature, header or tags), and each changed member needs its own note under the path the
  check prints: `#Thing.retries`, `#Thing.(2).text` for a member of a union's second arm,
  `#Thing.run.text` for a member of the object `run` takes, `#Thing.(run:static)` for a static
  member, `#Thing.()` and `#Thing.[index string]` for call and index signatures. A note on a member
  does not cover the members of its object. A note waives a changed item or a new required field,
  never a removal: no caller of a removed entry point, declaration or member keeps working, so the
  removal needs its major. That holds when a declaration changes form (an interface that becomes a
  type alias or a class, or gains a namespace of its name): `#<Name>` covers the change of form, and
  each member it loses is a removal. Moving an object literal into a named interface with the same
  members, as the whole edit, is a change of the item that held it, which a note covers; the members
  are compared through the interface. Dropping one overload is a change of `#<Name>`; note it only
  when the remaining signatures accept every call the dropped one did. A note that matches nothing it
  can waive fails.
- **Deprecating:** tag the item `@deprecated` and add a `Deprecated:` changeset. A name declared by
  several statements (overloads, merged interfaces) is deprecated only when every statement carries
  the tag, and a member only when every statement that declares it does.
- **A changeset stays until its release:** a pull request adds its own changesets. Only the release
  that ships a changeset (the one that appends to `releases` in `release/version-policy.json`) deletes
  it; any other pull request that deletes, renames or copies one fails. A later pull request may
  reword one or raise its bump, but one that drops a package, lowers a bump or drops an `Upgrade:`
  paragraph fails. On a maintenance branch `release/<N>.x`, a release deletes nothing: the dry-run
  counts what the release commit held as shipped.

The format is the one the Changesets tool reads; Omega's checks are
`scripts/version-policy/check-api-changes.mjs` (per pull request) and
`scripts/version-policy/release-plan.mjs` (before a release). Examples that a test parses are in
`scripts/version-policy/examples/`. The whole policy is in `docs/public-docs/help/versioning.md`.
