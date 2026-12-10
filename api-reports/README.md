# API reports

[API Extractor](https://api-extractor.com/)'s report of every entry point (`package.json` `exports`
subpath with types) of every library Omega publishes: `@omega/core`, `@omega/memory`, `@omega/sdk`,
`@omega/studio-protocol` and `@omega/studio-ui`. One file per entry point:
`<package>/index.api.md` for the package root, `<package>/<subpath>.api.md` for the others. Each
report holds every exported declaration's signature, its release and `@deprecated` tags, and the
types those signatures reach even when the entry point does not export them.

These are generated files, and they are tracked on purpose. The repository guide keeps generated
output under the ignored `.omega/`; the reports are the exception because they are a contract, like
`pnpm-lock.yaml`: a pull request shows its API change as a diff here, and the version-policy workflow
compares these files with the base branch to decide which changeset the change needs.

```sh
npm ci --ignore-scripts --prefix tools/api-extractor   # API Extractor, pinned in its own lockfile
pnpm --filter @omega/memory --filter @omega/core --filter @omega/sdk \
  --filter @omega/studio-protocol --filter @omega/studio-ui --sort build
pnpm api:reports          # rewrite the reports from the built declarations, and the stability summary on docs/public-docs/help/versioning.md
pnpm check:api-reports    # what CI runs: fails when a report differs from the build
```

Never edit a report by hand. After `pnpm api:reports`, review the diff and add a changeset
(`.changeset/README.md`). A change to a doc comment can refresh a report without changing its API;
the gate finds no API change in it and needs no changeset.
