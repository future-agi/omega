// Run evidence-and-labels.ts against the stand-in TurtleBot.
import { standInRobot } from "../../stand-in-robot.ts";
import { main as example } from "./evidence-and-labels.ts";

export async function main() {
  return example(standInRobot());
}

if (process.argv[1] === import.meta.filename) await main();
