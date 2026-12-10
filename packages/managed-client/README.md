# @omega/managed-client (internal)

An internal workspace package. It is not published, not listed in `release/distribution.json`, and has no API report or stability tier: nothing outside this repository should depend on it, and it can change in any commit.

It holds the typed HTTP client for a hosted Omega server and the approval-webhook sender that used to be part of `@omega/sdk`. The one caller in this repository is the managed terminal UI, which loads it lazily (`packages/cli/src/chat/tui/entry.tsx`); the CLI bundle inlines it.

Access to the Future AGI platform from your own code will be available in the Future AGI SDK:

```sh
pip install futureagi
npm i @future-agi/sdk
```

## Checks

```sh
pnpm --filter @omega/managed-client typecheck
pnpm --filter @omega/managed-client test
```

`src/audit-break-reason-parity.ts` is compiled with the package and fails the build when the client's list of audit-chain break reasons and `@omega/core`'s differ.
