// Run smoke-modes.ts with a fresh stand-in TurtleBot per mode.
import { standInRobot } from "../../stand-in-robot.ts";
import { main as example } from "./smoke-modes.ts";

export async function main() {
  const robots: Record<string, ReturnType<typeof standInRobot>> = {};
  await example((mode) => (robots[mode] = standInRobot()));
  return robots;
}

if (process.argv[1] === import.meta.filename) await main();
