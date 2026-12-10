// The command behind the output block of "Lease each lane's files": it plans the three lanes and
// leases them one by one, as the first step of three-lanes.ts does, with no git and no worker.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { planLanes } from "./three-lanes.ts";

export function main() {
  const result = planLanes();
  for (const lease of result.leases) {
    console.log(`lease ${lease.branch}: ${lease.paths.join(", ")} (owner ${lease.owner.id}, status ${lease.status})`);
  }
  for (const line of result.refused) console.log(line);
  return result;
}

if (process.argv[1] === import.meta.filename) main();
