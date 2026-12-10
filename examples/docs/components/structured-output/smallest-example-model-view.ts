// The script behind the structured-output page's "What the model sees" block: runs the smallest
// example against the recorded reply and prints what the model received, as captured on the wire.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { describeRequests, TICKET_REPLIES } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its value; this script prints only the request
  try {
    const { requests } = await withReplay({ exchanges: TICKET_REPLIES }, example);
    return describeRequests(requests);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
