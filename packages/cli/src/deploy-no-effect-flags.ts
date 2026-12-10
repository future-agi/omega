// Round 8, S15: the flags the shared deploy parser takes but a local command does not read. They used to be accepted
// and ignored (listed on each --help page under "Also accepted (no effect here)"); now each is refused with exit 2
// before anything runs, so a page lists exactly the flags its command accepts (deploy-r7-help.test.ts checks both ways).

const FULL_HELP = "(see omega deploy --help --all)";
const HEALTH_WAITERS = "the commands that wait for a new revision's /health: omega deploy --local-docker, env set, env unset, scale, rollback and rotate-token";

/** Round 9: where each flag of LOCAL_NO_EFFECT_FLAGS does apply, as the refusal names it (deploy-r9-s15.test.ts checks each claim). */
export const NO_EFFECT_FLAG_APPLIES: Readonly<Record<string, string>> = {
  "--port": "omega deploy --local-docker",
  "--runtime-image": "omega deploy --local-docker",
  "--base-image": "omega deploy --local-docker",
  "--rebuild-runtime": "omega deploy --local-docker --rebuild-runtime",
  "--no-studio": "omega deploy --local-docker --no-studio",
  "--no-project-env": "omega deploy --local-docker --no-project-env",
  "--keep-data": "omega deploy teardown --local-docker --keep-data",
  "--token-file": `the --control-plane and --platform commands ${FULL_HELP}`,
  "--org": `the --platform commands ${FULL_HELP}`,
  "--workspace": `the --platform commands ${FULL_HELP}`,
  "--idempotency-key": `restart, redeploy, env set, env unset and scale with --control-plane ${FULL_HELP}`,
  "--out": `omega deploy bundle, sbom and env pull ${FULL_HELP}`,
  "--env": "omega deploy --local-docker, env set, scale and rollback",
  "--env-file": "omega deploy --local-docker, scale and rollback",
  "--secret": "omega deploy --local-docker, env set, env unset, scale and rollback",
  "--timeout": HEALTH_WAITERS
};

/** The no-effect flags that take no value: the others drop their value with them from the printed command. */
const BARE_FLAGS: ReadonlySet<string> = new Set(["--rebuild-runtime", "--no-studio", "--no-project-env", "--keep-data"]);

/**
 * A flag given to a local command that does not read it: a usage error (exit 2), raised while parsing. With the invocation's arguments
 * (`args`, after `omega deploy`), the refusal ends with the same command without every no-effect flag it was given, pasteable as printed.
 */
export class DeployNoEffectFlagError extends Error {
  constructor(readonly flag: string, readonly command: string, args?: readonly string[], ignored: readonly string[] = [flag]) {
    const where = NO_EFFECT_FLAG_APPLIES[flag];
    const removed = ignored.filter((name) => args?.some((arg) => arg === name || arg.startsWith(`${name}=`)) === true);
    const corrected = args === undefined ? undefined : deployCommandLine(withoutFlags(args, removed, BARE_FLAGS));
    const portNote = flag === "--port" && ["env set", "env unset", "scale", "rollback"].includes(command)
      ? ` ${command} keeps the deployment's port;` : "";
    super(`${flag} has no effect for omega deploy ${command}; nothing was changed.${where === undefined ? "" : `${portNote} ${flag} applies to ${where}.`}` +
      (corrected === undefined || removed.length === 0 ? " Remove it and run the command again." : ` Run it without ${removed.join(" and ")}:\n  ${corrected}`));
    this.name = "DeployNoEffectFlagError";
  }
}

/** By local command (as the error names it): the flags it takes from the shared parser but never reads. */
export const LOCAL_NO_EFFECT_FLAGS: Readonly<Record<string, readonly string[]>> = {
  "--local-docker": ["--token-file", "--keep-data", "--out", "--org", "--workspace"],
  "env set": ["--token-file", "--no-project-env", "--no-studio", "--port", "--runtime-image", "--base-image", "--rebuild-runtime",
    "--keep-data", "--idempotency-key", "--org", "--workspace"],
  "env unset": ["--token-file", "--no-project-env", "--no-studio", "--port", "--runtime-image", "--base-image", "--rebuild-runtime",
    "--keep-data", "--idempotency-key", "--org", "--workspace"],
  scale: ["--token-file", "--no-project-env", "--no-studio", "--port", "--runtime-image", "--base-image", "--rebuild-runtime",
    "--keep-data", "--out", "--org", "--workspace"],
  rollback: ["--port", "--token-file", "--no-project-env", "--out", "--org", "--workspace"],
  teardown: ["--token-file", "--env", "--env-file", "--no-project-env", "--secret", "--no-studio", "--port", "--runtime-image",
    "--base-image", "--rebuild-runtime", "--out", "--timeout", "--org", "--workspace"]
};

/** The local command a parsed argv is, when it has a no-effect table; undefined for every other command and target. */
function localCommand(action: string, target: unknown, envAction: unknown, imageUri: unknown): string | undefined {
  if (target !== "local-docker") return undefined;
  if (action === "deploy") return imageUri === undefined ? "--local-docker" : undefined; // --image-uri checks its own flags
  if (action === "env") return envAction === "set" || envAction === "unset" ? `env ${envAction}` : undefined;
  return action === "scale" || action === "rollback" || action === "teardown" ? action : undefined;
}

/** Throws DeployNoEffectFlagError for the first flag given (in argv order) that the local command does not read. */
export function refuseNoEffectFlags(draft: object, explicit: ReadonlySet<string>, args?: readonly string[]): void {
  const field = (name: string): unknown => (Object.hasOwn(draft, name) ? (draft as Record<string, unknown>)[name] : undefined);
  const command = localCommand(String(field("action")), field("target"), field("envAction"), field("imageUri"));
  if (command === undefined) return;
  const ignored = LOCAL_NO_EFFECT_FLAGS[command]!;
  const flag = [...explicit].find((name) => ignored.includes(name));
  if (flag !== undefined) throw new DeployNoEffectFlagError(flag, command, args, [flag, ...[...explicit].filter((name) => name !== flag && ignored.includes(name))]);
}

import { deployCommandLine, withoutFlags } from "./deploy-pasteable.js";
