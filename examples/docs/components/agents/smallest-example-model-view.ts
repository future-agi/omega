// The script behind the agents page's "What the model sees" block: runs smallest-example.ts against
// the recorded OpenAI replies and prints what the model received on each request, as the replay
// captured it on the wire. From the repository root, with the snippet runner's loaders:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { describeRequests, SMALLEST_REPLIES } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its answer; this script prints only the requests
  try {
    const { requests } = await withReplay({ exchanges: SMALLEST_REPLIES }, example);
    return describeRequests(requests);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
