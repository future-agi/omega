---
"@omega/cli": patch
"@omega/hub": patch
---

Changed: Hub entries name Omega's packages as they are published, so that a copy can be installed and started outside this repository. A new entry from `omega hub new` has these names in its package.json, `omega hub add` prints the lines that start the copy with plain Node, and names a package of the project that is not Omega's and has such a name, and `omega hub run hub:...` from an installed command line says what to do instead.
