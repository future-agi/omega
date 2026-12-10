// The "Check that it works" command of the Write a custom provider how-to. It starts an in-house
// model service on 127.0.0.1, runs write-a-custom-provider.ts against it with a placeholder key and
// `live: false`, and prints what the service received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { startInHouseService } from "./in-house-service.ts";
import { main as task } from "./write-a-custom-provider.ts";

export const API_KEY = "placeholder-in-house-key";

/** Run the task against the stand-in service; return the result and what the service received. */
export async function runChecked(live = false) {
  const service = await startInHouseService(API_KEY);
  const saved = process.env.IN_HOUSE_API_KEY;
  process.env.IN_HOUSE_API_KEY = API_KEY;
  try {
    const { result, kit } = await task(service.baseUrl, live);
    return { result, kit, requests: service.requests };
  } finally {
    if (saved === undefined) delete process.env.IN_HOUSE_API_KEY;
    else process.env.IN_HOUSE_API_KEY = saved;
    await service.close();
  }
}

export async function main() {
  const { requests } = await runChecked();
  requests.forEach(({ body }, index) => {
    const turns = body.turns.map((turn) => turn.speaker).join(", ");
    const functions = body.functions.map((fn) => fn.name).join(", ") || "none";
    console.log(`service request ${index + 1}: turns ${turns}; functions ${functions}`);
  });
}

if (process.argv[1] === import.meta.filename) await main();
