---
"@omega/cli": patch
---

Fixed: one entry that needs a `.tsx` file no longer keeps `omega dev` and `omega serve` from starting, and no longer blocks a reload. That entry shows its error with the file, the line that imports it and a way out, and the other entries work. A path alias of `tsconfig.json` is named as one, no longer as a package to install, and a decorator is named with its line.
