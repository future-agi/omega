// The worker loads TypeScript with Node's built-in type stripping, on by default from Node 22.18.
// A project's installed tsx is loader advice only: native-launch.ts never forwards that preload.
// Startup checks the Node floor for TypeScript entries; load errors name the file and supported ways out.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { StudioEntryLoadError, StudioTypeScriptLoader } from "@omega/studio-protocol";
import { resolveProjectDependency } from "../module-scope.js";

/** The Node version whose type stripping is on without a flag. */
export const STUDIO_STRIP_TYPES_NODE = "22.18.0";

export interface StudioTypeScriptChoice {
  readonly loader: StudioTypeScriptLoader;
  /** Loader advice; native-launch.ts never forwards a tsx preload to the worker. */
  readonly execArgv: readonly string[];
}

/**
 * Picks project loader advice (tsx, native stripping, or none). When entry modules are supplied, first
 * checks the native Node floor for TypeScript entries, even if tsx is installed. No entry code is loaded.
 */
export function chooseStudioTypeScript(
  root: string, nodeVersion: string = process.versions.node,
  flags: readonly string[] = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)],
  entryModules: readonly string[] = []
): StudioTypeScriptChoice {
  if (!versionAtLeast(nodeVersion, STUDIO_STRIP_TYPES_NODE) && entryModules.some((module) => /\.(?:[cm]?ts|tsx)$/i.test(module))) {
    const message = `Studio TypeScript entries require Node ${STUDIO_STRIP_TYPES_NODE} or later; found Node ${nodeVersion}. Upgrade Node or use a JS build step.`;
    throw Object.assign(new Error(message), { code: "ERR_STUDIO_TYPESCRIPT_NODE_VERSION", stack: message });
  }
  const tsx = projectTsx(root);
  if (tsx !== undefined) return { loader: "tsx", execArgv: ["--import", pathToFileURL(tsx).href] };
  const stripping = versionAtLeast(nodeVersion, STUDIO_STRIP_TYPES_NODE) && !flags.includes("--no-experimental-strip-types");
  return { loader: stripping ? "strip-types" : "none", execArgv: [] };
}

/** The tsx loader the project declares and has installed, resolved from the project (module-scope.ts), or undefined. */
function projectTsx(root: string): string | undefined {
  return resolveProjectDependency(path.join(root, "package.json"), "tsx");
}

/** Diagnostic context only: a declaration is enough, even without an installed tsx. Never resolve or load it here. */
function declaresTsx(root: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return false;
    return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((field) => {
      const dependencies = (manifest as Record<string, unknown>)[field];
      return dependencies !== null && typeof dependencies === "object" && !Array.isArray(dependencies) && Object.hasOwn(dependencies, "tsx");
    });
  } catch { return false; }
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const parts = (value: string) => value.replace(/^v/, "").split(".").map((item) => Number.parseInt(item, 10) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return true;
}

const STRIP_TYPES_HELP = `Run omega dev on Node ${STUDIO_STRIP_TYPES_NODE} or later with its type stripping on (the default), or use a JS build step.`;
const UNSUPPORTED_TYPESCRIPT = "Studio runs TypeScript with Node's type stripping; enums and namespaces aren't supported. Use const objects or a JS build step.";

/**
 * A TypeScript-specific import failure as the entry's load error, or undefined for any other failure (the
 * loader's own message stands). `where` is the entry's module as the manifest names it.
 */
export function typeScriptLoadError(
  error: unknown, entryId: string, where: string, root: string, loader: StudioTypeScriptLoader
): StudioEntryLoadError | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = error instanceof Error ? error.message : String(error);
  const message = detail.split("\n")[0]!.trim();
  const at = sourceLine(error, root);
  if (code === "ERR_UNKNOWN_FILE_EXTENSION" && /\.(c|m)?tsx?\b/.test(message)) {
    return {
      code: "module_failed",
      message: `Entry "${entryId}": ${where} is TypeScript, and this worker uses only Node's type stripping (Node ${process.versions.node}).`,
      hint: STRIP_TYPES_HELP
    };
  }
  if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" || detail.includes("not supported in strip-only mode")) {
    if (declaresTsx(root)) {
      return { code: "module_failed", message: `Entry "${entryId}": ${at ?? where}: ${UNSUPPORTED_TYPESCRIPT}`, hint: null };
    }
    return {
      code: "module_failed",
      message: `Entry "${entryId}": ${at ?? where} uses TypeScript that Node's type stripping cannot run: ${message}.`,
      hint: "Use const objects or a JS build step."
    };
  }
  if (code === "ERR_INVALID_TYPESCRIPT_SYNTAX" || (error instanceof SyntaxError && at !== undefined)) {
    return {
      code: "module_failed",
      message: `Entry "${entryId}": ${at ?? where} has a syntax error: ${message}`,
      hint: loader === "none" ? STRIP_TYPES_HELP : "Fix it and save; Studio reloads on its own."
    };
  }
  return undefined;
}

/** `./entries/router.ts:12`, from the first stack line that names a file under the project. */
function sourceLine(error: unknown, root: string): string | undefined {
  const stack = error instanceof Error ? error.stack ?? "" : "";
  let real = root;
  try { real = realpathSync(root); } catch { /* the given root stands */ }
  for (const line of stack.split("\n")) {
    const match = line.match(/^\s*(?:at (?:.*?\()?|)(?:file:\/\/)?((?:[A-Za-z]:[\\/]|\/)[^()\n]+?\.(?:c|m)?[jt]sx?):(\d+)/u);
    if (match === null) continue;
    const rawPath = match[1]!;
    const sourcePath = /^\/[A-Za-z]:[\\/]/u.test(rawPath) ? rawPath.slice(1) : rawPath;
    for (const base of new Set([root, real])) {
      const pathApi = /^[A-Za-z]:[\\/]/u.test(sourcePath) || /^[A-Za-z]:[\\/]/u.test(base) ? path.win32 : path;
      const relative = pathApi.relative(base, sourcePath).split(pathApi.sep).join("/");
      if (!relative.startsWith("..") && !relative.includes("node_modules/")) return `./${relative}:${match[2]}`;
    }
  }
  return undefined;
}
