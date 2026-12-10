// `--install-command` and `--build-command` (omega deploy, deploy build, deploy dockerfile): a run's replacement for the
// project's omega.studio.json build.install and build.command, as langgraph build's flags of the same names are. The
// text is read as exec-form argv, the form the config takes (no shell is added): words split on spaces, with 'single' or
// "double" quotes grouping a word, or a JSON array of strings given whole. The argv then meets the config's own rules
// (parseBuildOverrides in @omega/agent-server: 1 to 64 items, 1 to 4096 characters each, no NUL or newline, a first item
// that is not an option, no secret-shaped value) before anything is built or sent. The overrides are for the run: they
// are never written to omega.studio.json, and output names the flags, never their values.

import { existsSync } from "node:fs";
import path from "node:path";
import { parseBuildOverrides, type BuildOverrides } from "@omega/agent-server";

export type { BuildOverrides };

/** A malformed build override: a usage error (exit 2) that never repeats the value it refuses. */
export class DeployBuildOverrideUsageError extends Error {
  readonly code = "OMEGA_CLI_USAGE" as const;
  constructor(message: string) {
    super(message);
    this.name = "DeployBuildOverrideUsageError";
  }
}

export const BUILD_OVERRIDE_FLAGS = ["--install-command", "--build-command"] as const;
export type BuildOverrideFlag = typeof BUILD_OVERRIDE_FLAGS[number];

const FIELD: Readonly<Record<BuildOverrideFlag, keyof BuildOverrides>> = { "--install-command": "install", "--build-command": "command" };

/** Whether `flag` (an option name, without any `=value`) is one of the two override flags. */
export function isBuildOverrideFlag(flag: string): flag is BuildOverrideFlag {
  return (BUILD_OVERRIDE_FLAGS as readonly string[]).includes(flag);
}

/**
 * A control-plane deploy carries the overrides in the bundled copy of omega.studio.json: a project without one is refused
 * as a usage error (exit 2) when the command is checked, before any request is sent or anything is bundled.
 */
export function refuseOverridesWithoutManifest(root: string, overrides: BuildOverrides | undefined): void {
  if (overrides === undefined || existsSync(path.join(root, "omega.studio.json"))) return;
  throw new DeployBuildOverrideUsageError("--install-command and --build-command reach a control plane through the project's omega.studio.json, " +
    "and this project has none. Add an omega.studio.json that lists its entries and deploy again, or deploy with --local-docker.");
}

/** `text` as exec argv, or a usage error naming `flag`. */
export function parseBuildCommand(flag: string, text: string): string[] {
  const refuse = (why: string): never => { throw new DeployBuildOverrideUsageError(`${flag} ${why}`); };
  if (/[\0\r\n]/u.test(text)) refuse("takes one line of text without NUL or newlines.");
  const trimmed = text.trim();
  if (trimmed === "") refuse("needs a command, such as \"npm run build\".");
  let argv: string[];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return refuse("starts with [ but is not a JSON array of strings; quote a word that starts with [."); }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) refuse("as a JSON array must hold only strings.");
    argv = parsed as string[];
  } else argv = words(trimmed, refuse);
  const field = FIELD[flag as BuildOverrideFlag];
  const problems = parseBuildOverrides(field === "install" ? { install: argv } : { command: argv }).problems;
  if (problems.length > 0) throw new DeployBuildOverrideUsageError(problems.join(" "));
  return argv;
}

function words(text: string, refuse: (why: string) => never): string[] {
  const out: string[] = [];
  let current: string | undefined;
  let quote: "'" | "\"" | undefined;
  for (const character of text) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined; else current = (current ?? "") + character;
    } else if (character === "'" || character === "\"") { quote = character; current ??= ""; }
    else if (character === " " || character === "\t") { if (current !== undefined) { out.push(current); current = undefined; } }
    else current = (current ?? "") + character;
  }
  if (quote !== undefined) refuse(`has an unterminated ${quote} quote.`);
  if (current !== undefined) out.push(current);
  return out;
}

/** The overrides with `flag`'s value set; a second value for the same flag is refused. */
export function withBuildOverride(existing: BuildOverrides | undefined, flag: string, text: string): BuildOverrides {
  const field = FIELD[flag as BuildOverrideFlag];
  if (existing !== undefined && Object.hasOwn(existing, field)) throw new DeployBuildOverrideUsageError(`${flag} is given more than once; give it once.`);
  return { ...(existing ?? {}), [field]: parseBuildCommand(flag, text) };
}

interface OverrideDraft { action: string; buildOverrides?: BuildOverrides | undefined }

/** The omega deploy rows (placed in DEPLOY_FLAGS): deploys only, where a build happens. */
export const DEPLOY_BUILD_OVERRIDE_ROWS = BUILD_OVERRIDE_FLAGS.map((flag) => ({
  names: [flag],
  value: "<cmd>",
  help: `deploy: run this command${flag === "--install-command" ? " in place of the dependency install (build.install)" : " after the project is added (build.command)"} for this run only; ` +
    "exec argv, split on spaces with 'single' or \"double\" quotes (or a JSON array); no shell",
  apply: (draft: OverrideDraft, value: string): void => {
    if (draft.action !== "deploy") throw new DeployBuildOverrideUsageError(`${flag} is for omega deploy, deploy build and deploy dockerfile; remove it here.`);
    draft.buildOverrides = withBuildOverride(draft.buildOverrides, flag, value);
  }
}));
