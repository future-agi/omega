---
"@omega/cli": patch
---

Fixed: when an entry imports a package of Omega by its short name, such as `@omega/core`, `omega dev` and `omega serve` say what to do: import the published package, `@future-agi/omega-core`. Run from a source checkout, they print the line that installs it, and no such line for a package that Omega does not publish. A deploy that refuses an alias of an Omega package names the published one.
