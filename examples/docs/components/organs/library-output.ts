// Run the library-organ examples on recorded replies and print what they print, for the page's
// output blocks: `body` for body-cycle.ts, `team` for team-learning.ts.
import { withReplay } from "@omega/core/testing";
import { main as bodyCycle } from "./body-cycle.ts";
import { BODY_CYCLE, TEAM_LEARNING } from "./replies.ts";
import { main as teamLearning } from "./team-learning.ts";

export async function main(which = process.argv[2] ?? "body") {
  delete process.env.OMEGA_LIVE_MODEL;
  return which === "team"
    ? withReplay({ exchanges: TEAM_LEARNING }, () => teamLearning())
    : withReplay({ exchanges: BODY_CYCLE }, () => bodyCycle());
}

if (process.argv[1] === import.meta.filename) await main();
