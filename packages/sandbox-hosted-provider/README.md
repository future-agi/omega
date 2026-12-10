# @omega/sandbox-hosted-provider

Hosted sandbox providers for Omega: Daytona and E2B behind the same `SandboxProvider` contract the
local and container providers implement, measured by the same `runSandboxConformance` kit.

```ts
import { createDaytonaSandboxProvider } from "@omega/sandbox-hosted-provider";

const provider = createDaytonaSandboxProvider(); // reads DAYTONA_API_KEY
try {
  const workspace = await provider.createWorkspace({ files: { "hello.py": "print('hi')" } });
  const result = await provider.exec(workspace, { command: "python3", args: ["hello.py"] });
  console.log(result.stdout);
} finally {
  await provider.close(); // deletes the hosted sandbox: this is what stops the billing
}
```

One hosted sandbox serves a provider instance; workspaces are directories inside it. Always call
`close()`. Each factory also sets a vendor-side lifetime ceiling as a backstop.

## Tests

`pnpm test` runs the keyless suites against local fake servers that execute commands for real.
`*.live.test.ts` run the conformance kit against the real service and skip themselves unless
`DAYTONA_API_KEY` / `E2B_API_KEY` is set. They create one small sandbox each and delete it.
