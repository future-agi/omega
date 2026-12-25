---
"@omega/core": patch
---

Fixed: a sandbox with a `commandDenylist` checks a long command line faster. The check searched the whole line again for each command in it, so the time grew much faster than the line; now it searches once. Measured on one machine: a script of 2,500 short commands took 0.8 s in 1.10.0 and takes 0.6 s now (0.3 s in 1.9.0), one of 10,000 took 4.1 s and takes 1.4 s (1.1 s in 1.9.0), one of 20,000 took 12.6 s and takes 2.1 s (3.1 s in 1.9.0). Some very long texts in a `$(cat <<EOF ... EOF)` are still slower than in 1.9.0: one of 1 MB took 68.4 s and takes 8.6 s (0.3 s in 1.9.0).

Upgrade: nothing to change. No export or option of `@omega/core` changes. If a very long text in a command line takes too long to check, save it as a file and use the file.
