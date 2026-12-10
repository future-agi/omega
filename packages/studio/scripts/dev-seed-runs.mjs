#!/usr/bin/env node
// Dev only: `OMEGA_STUDIO_DEV_SEED=1 pnpm --filter @omega/studio dev:seed --store <file> [--days 5] [--runs 50]`.
// Writes made-up runs into a local Studio dev store (src/dev/seed-runs.ts). Reads the built package: run `pnpm build` first.
// A relative --store is taken from the directory pnpm was started in (INIT_CWD), not this package.
import { studioDevSeedMain } from "../dist/dev/seed-runs.js";

process.exitCode = await studioDevSeedMain(
  process.argv.slice(2), process.env.INIT_CWD ?? process.cwd(), process.env,
  (line) => process.stdout.write(`${line}\n`), (line) => process.stderr.write(`${line}\n`)
);
