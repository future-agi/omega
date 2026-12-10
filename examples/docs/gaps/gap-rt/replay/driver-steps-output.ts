// The command behind the scripted driver output block. A stand-in model
// (shared/stand-in-model.ts) answers the one committed turn in OpenAI's wire format. No key, no
// network. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/replay/driver-steps-output.ts
import { withStandInModel } from "../shared/stand-in-model.ts";
import { main as driverSteps } from "./driver-steps.ts";

export const MODEL = "openai:gpt-4o-mini";

export async function main() {
  return withStandInModel(MODEL, () => ({ text: "Order 88 ships tomorrow." }), driverSteps);
}

if (process.argv[1] === import.meta.filename) await main();
