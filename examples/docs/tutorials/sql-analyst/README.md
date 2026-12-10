# SQL analyst

The code of the [Build a SQL analyst](../../../../docs/public-docs/tutorials/sql-analyst.md) tutorial: an agent that answers questions about a SQLite database with read-only SQL, and changes data only after a person approves the statement in the terminal.

| File | What it is |
| --- | --- |
| `shop.ts` | The sample shop database: customers, products and orders, in one SQLite file |
| `01-describe-the-database.ts` … `05-analyst.ts` | One complete program per tutorial step; each step imports what the earlier ones built |
| `challenges/` | Solutions to the tutorial's challenges |
| `checkpoint.ts` | Runs a step against recorded model replies and prints its Checkpoint (docs plumbing) |
| `*.test.ts` | The tests CI runs with no API key |

Run every checkpoint from the repository root, with no API key:

```sh
pnpm docs:snippets --only tutorials/sql-analyst
```

Run the finished analyst on a real model (this calls the vendor and bills your account):

```sh
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/sql-analyst/05-analyst.ts "Which product earns the most?"
```

## Use it as a template

The Omega packages are not published to npm, so a copy outside this repository links your built checkout, the same way `omega init` does:

1. Build the checkout: `pnpm install && pnpm build` at its root.
2. Copy `shop.ts` and the five step files into a new directory. Leave out `checkpoint.ts` and the tests: they import the docs test helpers.
3. Add a `package.json` with `"type": "module"`, a dependency `"@omega/core": "file:/path/to/omega/packages/core"`, and the dev dependencies `tsx` and `@types/node`. `@omega/core` depends on `@omega/memory` through the checkout's workspace, so pin that too, as `omega init` does: `"pnpm": { "overrides": { "@omega/memory": "file:/path/to/omega/packages/memory" } }` (with npm, the same map as a top-level `overrides`).
4. Run `node --import tsx 05-analyst.ts "<question>"` with your model key set.

The files import each other with `.ts` extensions, which `tsx` runs as they are. To type-check them with `tsc`, set `allowImportingTsExtensions` and `noEmit` in your `tsconfig.json`. Node.js 22.13 or later is needed for `node:sqlite`.
