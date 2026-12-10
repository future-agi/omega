// Start the two releases of "Pause for human approval" on recorded model replies and keep the store, so
// you can decide them yourself with the `omega workflow` commands. Prints one run id per release. From the
// repository root, with one OMEGA_STORE_KEY exported for this command and for the CLI:
//   export OMEGA_STORE_KEY="$(openssl rand -base64 32)"
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/approval/start.ts [store file]
import { withReplay } from "@omega/core/testing";
import { fixture, RELEASES } from "./check.ts";
import { startRelease } from "./release.ts";

export async function main(storePath = ".omega/workflow-runs.json"): Promise<string[]> {
  const { result } = await withReplay(fixture, async () => {
    const lines: string[] = [];
    for (const release of RELEASES) {
      const record = await startRelease(release, storePath);
      lines.push(`${release.version}: ${record.id} ${record.status}`);
    }
    return lines;
  });
  return result;
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).join("\n"));
