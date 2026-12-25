---
"@omega/cli": patch
---

Fixed: when something other than an Omega Hub registry answers `omega hub` (a proxy, a sign-in page, a wrong `--registry`), or the registry's answer lacks a field the command needs, the command now says in one line that the registry gave an unexpected answer, with its host and the HTTP status. Before, it failed with a sentence such as `Cannot read properties of undefined (reading '0')` or showed the start of the page. `omega hub login` now checks the whole answer before it stores the token. The exit code changes only where such an answer was taken for a good one, and is then 1:

- `omega hub show`, `add`, `run` and `new --from` ended with 3 and said that every version was yanked.
- `omega hub outdated` ended with 0 and said that everything was up to date.
- `omega hub status <id>` ended with 0 and printed `Submission undefined`.
