import { readFileSync } from "node:fs";
import path from "node:path";
import { readJsonFileSafely } from "./config.js";

export function defaultPackageScriptCommand(workspaceRoot: string, scriptName: "build" | "test" | "lint"): string | undefined {
  const pkg = readJsonFileSafely(path.join(workspaceRoot, "package.json"));
  const scripts = pkg?.scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) {
    return undefined;
  }
  if (typeof (scripts as Record<string, unknown>)[scriptName] !== "string") {
    return undefined;
  }
  const pm = detectPackageManager(workspaceRoot);
  if (pm === "npm") {
    return scriptName === "test" ? "npm test" : `npm run ${scriptName}`;
  }
  return `${pm} ${scriptName}`;
}

function detectPackageManager(workspaceRoot: string): "pnpm" | "yarn" | "npm" {
  if (fileExists(path.join(workspaceRoot, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (fileExists(path.join(workspaceRoot, "yarn.lock"))) {
    return "yarn";
  }
  return "npm";
}

function fileExists(file: string): boolean {
  try {
    readFileSync(file);
    return true;
  } catch {
    return false;
  }
}
