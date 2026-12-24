---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a command line that sets a variable from a value only the shell knows and then starts a program with it, such as `DIR=$PWD/build; make -C $DIR`, is asked about, because what it starts cannot be told from its text. Where nobody can answer (`commandApproval` in the library, `omega web`, a script), the line is refused, and the refusal now says how to write it so that it runs.

Upgrade: write the value out where it is used, for example `make -C $PWD/build` instead of `DIR=$PWD/build; make -C $DIR`.
