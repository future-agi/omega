// The command behind each output block on the Deliverables options page: it runs one example from
// options.ts, named by the first argument, and prints the lines it returns. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-work/deliverables/options-output.ts register
import {
  createRequestFields,
  editedOnDisk,
  fallbackOption,
  indexOption,
  indexOwners,
  registerOptions,
  requestErrors,
  versionAndCompareBounds
} from "./options.ts";

export const OPTION_EXAMPLES = {
  "edited-on-disk": editedOnDisk,
  fallback: fallbackOption,
  index: indexOption,
  register: registerOptions,
  "create-request": createRequestFields,
  "request-errors": requestErrors,
  bounds: versionAndCompareBounds,
  owners: indexOwners
} as const;

export async function main(name = process.argv[2] ?? "") {
  const run = OPTION_EXAMPLES[name as keyof typeof OPTION_EXAMPLES];
  if (run === undefined) {
    throw new Error(`name one example: ${Object.keys(OPTION_EXAMPLES).join(", ")}`);
  }
  const lines = await run();
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
