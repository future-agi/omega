import { createHash } from "node:crypto";
import { readLocalMachineId } from "./local-machine-id.js";

const [stateDir, etc, dbus] = process.argv.slice(2);
if (!stateDir || !etc || !dbus) throw new Error("Expected state directory and OS file fixtures.");
// Only a digest leaves the child; no raw generated identity is printed.
const id = await readLocalMachineId(stateDir, { systemPaths: [etc, dbus] });
process.stdout.write(createHash("sha256").update(id).digest("hex"));
