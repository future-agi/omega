---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: on macOS and Linux, tools that keep a cache in your home folder work in a chat again, among them `go test`, `uv run`, Maven, Gradle, Cargo with a new package, pre-commit, and `npm install` of packages that download a browser. They stopped with "Permission denied", because a command may not write there. Each project now has a folder of its own for this, `~/.cache/omega/builds/<project>`. Your own caches are read where the tool can do that, and never written. Omega does not delete it; `omega doctor` names its size, and you can delete it at any time.

Changed: when a command fails and names a place outside those it may write, its output says so, so that the agent does not try the same again and again.

Two things still need a terminal of your own: the very first `dotnet` command on a computer, and `pnpm add` in a project whose packages you installed with pnpm yourself.

Upgrade: nothing to do. The first build of a project in a chat may download again what you have already.
