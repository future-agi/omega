---
"@omega/cli": patch
---

Fixed: `omega dev` and `omega serve` start in a package of an npm, pnpm, yarn or bun workspace. When the workspace's own list names the package, its code can also load what is installed in the root's `node_modules` and the workspace's packages that are linked there, and `omega dev` reloads when the sources of a workspace package change that it names in its `package.json`. No other file of the root is loaded. Until now the start ended with "The module file is outside the admitted project root" or "Studio refused this project's own Omega core". For a package that the list does not name, the message now says what works: an `omega.studio.json` in the repository's root folder.
