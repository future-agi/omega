// The command behind the Approvals page's rejected-result output block: reject-result.ts, with the
// smallest example's two recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/reject-result-output.ts
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./smallest-example-output.ts";
import { main as example } from "./reject-result.ts";

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
