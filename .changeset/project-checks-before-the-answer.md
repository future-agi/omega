---
"@omega/cli": minor
---

Added: after Omega changed code, it runs the tests of the project, its type check or build and its linter before it answers, when it has not done so itself. It finds them in `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod` or a `Makefile`, runs at most three, for two minutes together, and only in a directory that you trust and commands that need no question: with full access, or after your yes to that command. What fails goes back to the model, which can repair it twice. A line below the answer names each check with its result, also one that did not run. `/verify off` ends it.
