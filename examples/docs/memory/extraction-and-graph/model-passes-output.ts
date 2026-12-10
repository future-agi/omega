// The command behind the model-passes output block: the example, run against recorded replies.
import { withReplay } from "@omega/core/testing";
import { main as example } from "./model-passes.ts";
import { MODEL_PASS_REPLIES } from "./model-replies.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: MODEL_PASS_REPLIES }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
