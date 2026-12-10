# @omega/hub

The Omega Hub entry format, `omega-hub/v1`, in one plain-ESM package with no dependencies, so the `omega hub` CLI, CI, the Discussions Action and the docs site sync share one implementation.

- `schema/omega.hub.schema.json`: the JSON Schema of `hub/<id>/omega.hub.json`, for editors.
- `validateEntry` and `validateAll`: the static rules R1-R13. The CLI's `omega hub check` adds R14 (the keyless test) and R15 (the recording is fresh).
- `buildCatalog(repoRoot, { commit })`: the catalog, `omega-hub-catalog/v1`, a pure function of the files and the commit.
- `parseCast`, `writeCast`, `scrubText`, `redactText`, `compareOutputs`: asciicast v2 recordings.
- `checkPullRequest`: the pull request rules P1-P5.
- `scaffoldFiles` and `remixFiles`: what `omega hub new` writes, from `template/`.
- `packEntry(dir)`: the canonical bundle, `omega-hub-bundle/v1` (a gzip tar of `entry/` and, for an Official entry with `source`, `source/`; byte-sorted, mode 0644, mtime 0). The same folder gives the same bytes on every host, and they are the bytes the Hub registry's checker writes, so `bundleSha256` matches. `readBundle` reads one strictly; `entryDigest` is the catalog digest a lock records.
- `version` and `disclosure`: the two fields `omega hub publish` requires (plain MAJOR.MINOR.PATCH with no leading zeros, and what the entry contacts, reads, runs, keeps running and stores). R1 checks their shape when present; `publishFindings` says what a publish still needs, including a registry remix's "Derived from publisher/name." summary. The summary stays 20-200 characters; `network`, `files` and `credentials` allow 4-1200 characters each, while `shell` and `background` stay 4-300. All six strings are required and unknown disclosure fields are rejected. Registry remixes preserve confirmed category text without truncation; replace the summary placeholder before publishing.
- `remix_of`: another entry's id, a GitHub URL, or for a remix of a Hub registry version `publisher/name@version` (R10 checks the shape; the registry checks the version is approved and not blocklisted).

```bash
pnpm --filter @omega/hub test
pnpm --filter @omega/hub typecheck
```

The validator is the judge; `test/schema.test.mjs` keeps the JSON Schema's fields, enums and patterns equal to the validator's. `test/fixtures/rules.json` holds one failing case per rule, including the cases ported from the retired gallery generator.
