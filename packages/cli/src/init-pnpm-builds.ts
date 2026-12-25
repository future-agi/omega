/**
 * What an init project tells pnpm about build scripts. pnpm runs a dependency's build script only when the project says
 * yes. An init project has one dependency with such a script: esbuild, which tsx brings. esbuild works without it, so
 * the project says no. While that answer is missing, pnpm 10 shows a notice, and pnpm 11 and later end the install with
 * an error (ERR_PNPM_IGNORED_BUILDS).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const WORKSPACE_FILE = "pnpm-workspace.yaml";

/** The answer, for pnpm-workspace.yaml: pnpm 11 and later read `allowBuilds`, the first versions of pnpm 10 only the list. */
export const INIT_PNPM_BUILD_LINES: readonly string[] = [
  "# esbuild (tsx brings it) works without its build script, so pnpm does not run it. pnpm 11 and later end an",
  "# install with an error while this answer is missing.",
  "allowBuilds:",
  "  esbuild: false",
  "ignoredBuiltDependencies:",
  "  - esbuild",
];

/** The pnpm-workspace.yaml whose settings pnpm uses in `dir`: its own, or the nearest one above it. */
export function pnpmWorkspaceFileOf(dir: string): string | undefined {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const file = path.join(at, WORKSPACE_FILE);
    if (existsSync(file)) return file;
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * The file with the answer, for a project outside every pnpm workspace. Inside one there is none: the file would take
 * the project out of that workspace, whose own settings count there (initPnpmWorkspaceNote says what they need).
 */
export function initPnpmBuildFiles(
  targetDir: string,
): readonly { readonly path: string; readonly content: string }[] {
  if (pnpmWorkspaceFileOf(targetDir) !== undefined) return [];
  return [
    {
      path: WORKSPACE_FILE,
      content: [
        "# Written by omega init, for pnpm.",
        "packages:",
        '  - "."', // this project only; older versions of pnpm refuse a file without the list
        ...INIT_PNPM_BUILD_LINES,
        "",
      ].join("\n"),
    },
  ];
}

/** For a project that uses somebody's pnpm-workspace.yaml, and that file does not speak of esbuild: what to add there. */
export function initPnpmWorkspaceNote(targetDir: string): string | undefined {
  const file = pnpmWorkspaceFileOf(targetDir);
  if (file === undefined) return undefined;
  try {
    if (readFileSync(file, "utf8").includes("esbuild")) return undefined;
  } catch {
    return undefined;
  }
  return `pnpm workspace: ${file} counts for this folder. With pnpm 11 or later, add there: allowBuilds: { esbuild: false }`;
}
