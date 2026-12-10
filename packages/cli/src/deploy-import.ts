import { writeFileSync } from "node:fs";
import path from "node:path";
import { readForeignSources } from "@omega/studio";
import type { DeployCommandIo } from "./deploy-command.js";
import { foreignGraphLine } from "./deploy-agents-output.js";

export function deployImportHelp(): string {
  return [
    "omega deploy import <langgraph.json>",
    "Describe foreign graphs as metadata-only, not runnable; no deployment target is needed.",
    "Create omega.studio.json beside the input, create-only: never overwrite a file or follow an output symlink.",
    "No modules execute, no env files are read and no env-map values are copied. Env and secret names are supplied later.",
    "Use import --help or -h, or import <langgraph.json> --help (also -h), without reading or writing any files.",
    "Import accepts one input and only --help/-h; no other arguments or flags. It creates no runnable deploy entries."
  ].join("\n");
}

export function deployImportCommand(args: readonly string[], io: DeployCommandIo): number {
  const [input, flag] = args;
  if ((args.length === 1 && (input === "--help" || input === "-h")) ||
      (args.length === 2 && input?.trim() && !input.startsWith("-") && (flag === "--help" || flag === "-h"))) {
    io.print(deployImportHelp());
    return 0;
  }
  if (args.length !== 1 || !input?.trim() || input.startsWith("-")) throw new Error("Usage: omega deploy import <langgraph.json> (one input; use --help or -h for help; no other arguments or flags).");
  const { root, manifest, graphs } = readForeignSources(input);
  const output = path.join(root, "omega.studio.json");
  try { writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" }); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new Error("omega.studio.json already exists; import never overwrites it or follows an output symlink.");
    throw error;
  }
  io.print(`Wrote ${output}: described only, not runnable until runtime support is available.`);
  for (const graph of graphs) io.print(foreignGraphLine(graph));
  io.print("Env and secret names are supplied later; no env file was read or env-map value copied. No runnable deploy entries were created.");
  return 0;
}
