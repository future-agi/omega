# KI-253: approval grants by pattern or range (design note for fi-security)

Scope `"pattern"` is a per-decision choice like `"keys"`. The default stays `"exact"`. It ships available, with no flag.
`matchPatterns` maps an argument name to one of `{ glob }` (string argument) or `{ min, max }` (finite number argument, both bounds inclusive and required).

## Glob syntax
One metacharacter, `*`: one or more characters from `[A-Za-z0-9._+-]`. Every other character matches itself, case-sensitive, code unit for code unit.
Refused at decide time: `? [ ] { } ! \`, `**`, empty, over 256 units, `\p{Cc}`/`\p{Cf}`, not equal to its NFKC form.
The matcher is hand-written and iterative (two pointers, one backtrack point per star): no `RegExp`, no recursion. Work is at most glob length (256) times value length (1024).
Dotfile choice: a `*` does not match a `.` at the start of a path segment; a value with a `.` or `..` segment (split on `/` or `\`) is not covered by any glob.
Values are not normalised before matching.

## Listing choice
`summarizePermissionGrant` prints `matchPatterns` as names and kinds only (`{ version: "glob", amount: "range" }`), not glob text or bounds, since those are value fragments.

## Rules and pinning tests (describe `argument scope pattern` in packages/core/src/permissions-argument-scope.test.ts unless noted)
| Rule | Guard | Pinned by (test title prefix) |
|---|---|---|
| 1 | same key set | `rule 1` |
| 2 | unnamed key equals request | `rule 2` |
| 3 | glob key: string, <=1024 units, matches | `rule 3` |
| 4 | range key: finite number within bounds | `rule 4` |
| 5 | stored pattern re-validated; malformed reads exact | `rule 5`, `CONTROL rule 5`; ppoll-grants-args.test.ts `[rule 5/15 grant.matchPatterns]` |
| 6 | `*` set and literal matching | `rule 6` |
| 7 | reserved/refused glob characters | `rule 7` |
| 8 | path segments and dotfiles | `rule 8` |
| 9 | no unicode normalisation | `rule 9` |
| 10 | iterative bounded matcher, caps | `rule 10` |
| 11 | decide refusals (missing, other scope, reject, edited arguments, matchKeys) | `rule 11`; ppoll `[rule 11/15 decision.matchPatterns]` |
| 12 | key must be an own request argument; `__proto__`/`constructor`/`prototype` | `rule 12` |
| 13 | request's own value satisfies its pattern | `rule 13` |
| 14 | range shape | `rule 14` |
| 15 | own-only reads, UNDETERMINED refused/exact | `rule 15`; ppoll `[rule 15 decision.matchPatterns]` |

## Estimate
About 150 changed non-test core lines and 35 CLI lines, well under 400. Helpers go at the end of permissions.ts; in-place edits follow the "Where it plugs in" list.
Downgrade: a runtime at BASE reads a stored `"pattern"` grant as `"exact"`, which only narrows.
