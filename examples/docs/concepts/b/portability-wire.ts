// What each vendor received when portability.ts ran: the endpoint, the wire format, the model name
// sent and the tools offered. Runs under the recorded replies, with no key and no network.
import { withReplay } from "@omega/core/testing";
import { main as example } from "./portability.ts";
import { PORTABILITY_EXCHANGES } from "./portability-replies.ts";

export async function main() {
  const log = console.log;
  console.log = () => {};
  const { requests } = await withReplay({ exchanges: PORTABILITY_EXCHANGES }, () => example()).finally(() => {
    console.log = log;
  });
  const lines = requests
    .filter((request) => request.view.toolResults.length === 0)
    .map(({ url, view }) => `${new URL(url).host}  ${view.wire}  model=${view.model}  tools=${view.tools.join(",")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
