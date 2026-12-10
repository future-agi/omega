import { inspectLocalSessionMachine } from "./local-session-workspace.js";

// Fresh-process identity probe for the filesystem-backed ownership tests; no cached parent state.
const baseDir = process.argv[2];
if (!baseDir) throw new Error("A private test base directory is required");
process.stdout.write(JSON.stringify(await inspectLocalSessionMachine(baseDir)));
