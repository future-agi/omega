# Omega Hub entries

Each folder here is one Omega Hub entry: an app, agent, team, skill, plugin, MCP server or workflow that anyone can copy, run with no key, then run with their own key. The site shows them at https://docs.futureagi.com/hub; the guide is [docs/public-docs/how-to/tools/use-the-omega-hub.md](../docs/public-docs/how-to/tools/use-the-omega-hub.md).

## An entry

```
hub/<id>/
  omega.hub.json   the manifest (omega-hub/v1; schema: packages/hub/schema/omega.hub.schema.json)
  package.json     { "private": true, "type": "module" }, so the files run as ES modules wherever they are copied,
                   and "dependencies" with the published name of each Omega package that the code imports
  README.md        What it does, Run it with no key, Run it with your key (when it lists live models), How it works, Make it yours
  main.ts          what run.keyless starts (any name, .ts or .mjs)
  main.test.ts     the keyless test CI runs (node:test)
  demo.cast        the recorded keyless run (asciicast v2), written by omega hub check <id> --record
  .env.example     one NAME= line per key, values empty (when models.live lists a model)
```

Folders starting with `_` or `.` are not entries. An entry is self-contained: relative imports stay inside its folder, and it imports only `node:*` built-ins and Omega packages.

The code imports a package by its name in this repository, and npm has it under its published name. So `package.json` says both, for example `"@omega/core": "npm:@future-agi/omega-core@^1"`, and `npm install` then `node main.ts` starts a copy without this repository. `scripts/release/hub-entries.test.mjs` checks it.

## Add one

```bash
omega hub new my-entry --kind agent --author <your-github-handle>
# edit hub/my-entry: the code, README.md and omega.hub.json
omega hub check my-entry --record
```

`omega hub check` runs exactly what CI runs: the static rules R1-R13 of `@omega/hub` (manifest shape, id and folder, files and sizes, `.env.example`, self-contained imports, key names and no credential values, wording, README sections, the recording, remixes, `source`, dates, license), the keyless test under the runner preload (R14: the repository's sign-in guard and the network guard), and a fresh keyless run compared with `demo.cast` (R15). The keyless test and run each have 180 s, except `ci-release-gate`, which alone has 240 s until the CLI startup fix lands, because it starts the CLI about 60 times at about 2.7 s each (`TEST_TIMEOUT_EXCEPTIONS_MS` in `packages/cli/src/hub/hub-check.ts`). Print deterministic output (fixed dates, seeded ids) or list patterns in `demo.redact`. R5 is static analysis: it reads `import` and `require` of literal names and does not see `createRequire(import.meta.url)(name)` or `import()` of a computed string, so keep human review for imports.

Open one pull request per community entry. In CI the pull request rules also apply: one community entry per pull request (P1), `author.github` is the pull request's author unless a maintainer adds `hub-on-behalf` (P2), and only maintainers set `featured` (`hub-featured`), `hidden` (`hub-moderation`) or a maintainer author (`hub-maintainer`).

## Keys

Entries name the environment variables they read, never their values. `omega hub run <id> --live <vendor:model>` checks the names, prints `set` or `missing`, and runs with at most `models.maxCalls` model calls.

## Type-check

```bash
pnpm exec tsc -p hub/tsconfig.json --noEmit
```
