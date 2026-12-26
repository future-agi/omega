---
"@omega/cli": patch
"@omega/hub": patch
---

Fixed: `omega hub check` and `omega hub publish` refuse an entry whose package.json asks npm for a package of Omega by its short name alone, such as `"@omega/core": "^1"`. npm has a package of somebody else under that name. The message gives the line to write instead. They also refuse every other package in package.json, a lock file, the settings of a package manager, and `overrides`, `resolutions`, `workspaces` or bundled dependencies, because these change what gets installed and no review shows it. `omega hub add` always prints the install line with both names of each package.
