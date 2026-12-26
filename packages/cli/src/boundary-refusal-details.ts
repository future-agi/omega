import os from "node:os";
import path from "node:path";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./chat/terminal-text-sanitizer.js";

/** What to do about it: the folder that holds both the project and the refused file, when there is one that is not a whole drive or home. */
function nextStep(refusedFile: string, projectRoot: string): string {
  const paths = /^(?:[A-Za-z]:|\\\\)/.test(projectRoot) ? path.win32 : path.posix;
  let shared = projectRoot;
  for (;;) {
    const relative = paths.relative(shared, refusedFile);
    if (relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative))
      break;
    const parent = paths.dirname(shared);
    if (parent === shared) break;
    shared = parent;
  }
  const inside = "copy the file, or install its package, into the project folder";
  return shared === paths.parse(shared).root || shared === os.homedir()
    ? `  Next: ${inside}.`
    : `  Next: run omega dev in the folder that holds both (${shared}) and name your module with --workflow, or ${inside}.`;
}

/**
 * The local paths a Studio boundary refusal names, as lines for the terminal. The refusal carries them in its
 * `details` (a refused file and the admitted directories), never in its message: the message is what crash
 * telemetry reads, and telemetry carries no local paths. A Studio database another process holds is named the same way,
 * and so is the lock of a memory that another program does not give back, with what a person can do.
 * Anything else returns "".
 */
export function boundaryRefusalDetailLines(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const details: unknown = Object.getOwnPropertyDescriptor(error, "details")?.value;
  if (details === null || typeof details !== "object") return "";
  const field = (name: string): string | undefined => {
    const value: unknown = Object.getOwnPropertyDescriptor(details, name)?.value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const lockedFile = field("lockedFile");
  if (lockedFile !== undefined) return `  Locked file: ${lockedFile}\n`;
  const heldLease = field("heldLease");
  if (heldLease !== undefined)
    return `  ${replaceControlCharsWithSpaces(sanitizeExternalTerminalText(heldLease))}\n`;
  const refusedFile = field("refusedFile");
  if (refusedFile === undefined) return "";
  const lines: string[] = [`  Refused file: ${refusedFile}`];
  const projectRoot = field("projectRoot");
  lines.push(
    projectRoot === undefined
      ? "  Admitted project root: none yet (the project had not loaded)"
      : `  Admitted project root: ${projectRoot}`,
  );
  const runtimeDir = field("installedRuntimeDir");
  if (runtimeDir !== undefined) lines.push(`  Installed Omega runtime directory: ${runtimeDir}`);
  if (projectRoot !== undefined) lines.push(nextStep(refusedFile, projectRoot));
  return `${lines.join("\n")}\n`;
}
