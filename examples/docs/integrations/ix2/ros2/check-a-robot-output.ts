// Run check-a-robot.ts against the stand-in TurtleBot and print what the robot received.
import { standInRobot } from "./stand-in-robot.ts";
import { main as example } from "./check-a-robot.ts";

export async function main() {
  const robot = standInRobot();
  const kit = await example(robot);
  console.log(`robot received: ${robot.log.join(", ")}`);
  return { kit, robot };
}

if (process.argv[1] === import.meta.filename) await main();
