// The managed task tenancy law: which account owns a task submitted to a managed agent, and so
// which memory bucket the task reads and writes. It refuses rather than guesses.
import { resolveManagedTaskOwner, type ManagedTaskOwnerInput } from "@omega/core";

export async function main() {
  const spec = { specAccountId: "acct-operator" };
  const single = { ...spec, specTenancy: "single-account" as const };
  const perCaller = { ...spec, specTenancy: "per-caller" as const };
  const caller = { submittedOwnerAccountId: "acct-b" }; // (1)
  const cases: [string, ManagedTaskOwnerInput][] = [
    ["single-account, no caller named", single],
    ["single-account, other caller", { ...single, ...caller }],
    ["per-caller, no caller named", perCaller],
    ["per-caller, caller named", { ...perCaller, ...caller }],
    ["two callers named", { ...perCaller, ...caller, metadata: { workspaceAccountId: "c" } }], // (2)
    ["undeclared, caller named", { ...spec, ...caller }],
    ["undeclared, no caller named", spec],
    ["undeclared, fallback on", { ...spec, undeclaredTenancyFallback: true }] // (3)
  ];
  for (const [label, input] of cases) {
    try {
      const owner = resolveManagedTaskOwner(input);
      console.log(`${label}: ${owner.ownerAccountId} (origin ${owner.origin})`);
    } catch (error) {
      console.log(`${label}: refused: ${/^[^;.]*/.exec((error as Error).message)?.[0]}`);
    }
  }
}

if (process.argv[1] === import.meta.filename) await main();
