// The command behind the output block of the migration guides' "After the port" section: it runs
// the example against the scripted replies the test uses and prints what the example prints. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { purchasingTeam } from "./purchasing-team-replies.ts";
import { main as example } from "./purchasing-team.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODELS.openai, purchasingTeam(), () => example(MODELS.openai));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
