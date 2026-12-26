---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a command line that sets a variable to a text with the name `omega` or `deploy` in it, cuts that text and starts a program with it, such as `F=omega-x.tgz; $TAR ${F%.tgz}`, is asked about, because what it starts cannot be told from its text. Where nobody can answer (`commandApproval` in the library, `omega web`, a script), the line is refused, and the refusal now says how to write it so that it runs. A folder, a number or the output of a command in a variable (`DIR=$PWD/build; make -C $DIR`) asks nothing.

Upgrade: write the value out where it is used, for example `$TAR omega-x` instead of `F=omega-x.tgz; $TAR ${F%.tgz}`.
