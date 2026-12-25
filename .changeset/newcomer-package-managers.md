---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: a project from `omega init` installs with pnpm 11 and 12. It now tells pnpm not to run esbuild's build script,
which esbuild does not need; before, `pnpm install` ended with an error. Inside your own pnpm workspace, `omega init`
names the line to add there.

`omega update` knows a copy that pnpm, Yarn or bun installed, and names that program's own command. pnpm 11 and later
and Yarn 4 install a new version only when it is a day old: until then Omega says from when, and the chat does not offer
the version yet. When npm gives the installed version again although a newer one is out, `omega update` says so and no
longer says that you are up to date.

`omega dev --help` now says how TypeScript entries are loaded and what Omega sends. The refusal of `omega serve` without
a Node bridge no longer says that the npm package has none.
