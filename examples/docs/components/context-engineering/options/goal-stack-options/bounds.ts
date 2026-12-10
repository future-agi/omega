// GoalStackOptions: the bounds of a goal stack. The runtime drives the stack through the
// omega_subgoal tool; here the same methods are called directly, so each bound is easy to see.
import { GoalStack } from "@omega/core";

export async function main() {
  const stack = new GoalStack({
    maxOpenFrames: 2, // (1)
    maxClosedHistory: 2, // (2)
    maxGoalChars: 24 // (3)
  });
  stack.push({ goal: "Read the whole report and summarise every table in it", turn: 0 });
  stack.push({ goal: "Read page 1", turn: 1 });
  stack.push({ goal: "Read page 2", turn: 2 }); // (4)
  const openAfterPush = stack.openFrames();
  const closedAfterPush = stack.closedFrames();
  stack.pop({ turn: 3 });
  stack.pop({ turn: 4 });
  return { openAfterPush, closedAfterPush, closedAtEnd: stack.closedFrames() };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
