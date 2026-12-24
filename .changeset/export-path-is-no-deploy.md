---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a line that adds a folder to `PATH`, such as `export PATH=$PATH:/snap/bin && git status`, no longer asks as if it changed a deployment. The same holds for any `export`, `readonly` or `declare` that keeps the variable's old value, and for a default such as `: ${PORT:=3000}`. A line that puts a folder in front (`export PATH=./bin:$PATH`) still asks in `omega chat` where commands run without a kernel sandbox, and the question now names the reason.

Upgrade: nothing to change for `@omega/core` users.
