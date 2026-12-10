// The output block under "Minimal example" on integrations/models/bring-your-own-provider: runs
// in-house.ts against the in-process stand-in for the service (no network) and prints what it prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./in-house.ts";
import { installStandIn, SERVICE_KEY } from "./stand-in.ts";

export async function main() {
  process.env.IN_HOUSE_API_KEY = SERVICE_KEY;
  const service = installStandIn();
  try {
    return await example();
  } finally {
    service.restore();
    delete process.env.IN_HOUSE_API_KEY;
  }
}

if (process.argv[1] === import.meta.filename) await main();
