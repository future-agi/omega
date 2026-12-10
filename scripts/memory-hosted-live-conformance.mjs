#!/usr/bin/env node
// One command for the nine hosted memory stores: runs the conformance kit against each store whose
// documented variables are present, reports SKIPPED (naming the missing variable) for the rest, and
// writes a value-free JSON summary (default .omega/memory-hosted-live-conformance/summary.json).
//
//   pnpm -r --sort build && pnpm memory:live-conformance [--out <file>] [--store <id>]...
//
// `--list` prints, per store, the account and the variable names a live run needs. It never prints a value.
import { describeAllHostedLiveRequirements, runAllHostedLiveConformanceCommand } from "../packages/core/dist/index.js";

const argv = process.argv.slice(2);
if (argv.includes("--list")) {
  for (const row of describeAllHostedLiveRequirements()) {
    process.stdout.write(`${row.store}\n  needs: ${row.account}\n  variables: ${row.variables.join(", ")}\n`);
  }
  process.exit(0);
}
process.exitCode = await runAllHostedLiveConformanceCommand(argv);
