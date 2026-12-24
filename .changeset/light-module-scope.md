---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: short commands end sooner, and the first orchestration script starts sooner. `@omega/studio/module-scope` loaded `@omega/core`, the memory package and esbuild for one small function. In the published command line on a 16-core Linux machine that import took about 1.1 s and now takes 9 ms. A command that starts the background send of usage data at its end waited for it when it had not loaded core itself. The launcher of orchestration scripts loaded all of Studio, about 1.3 s, or 0.14 s when core was loaded already, and now loads that module only.
