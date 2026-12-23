/**
 * @module harness-os/sandbox-docker/build-folder
 *
 * The writable places of a container whose root filesystem is read-only, and the variables that send Go to the one
 * programs may start from. Docker mounts `/tmp` without permission to run programs, while `go test` and `go run` start
 * what they have just built from a temporary folder and from Go's build cache. `/tmp` keeps that protection: Go gets
 * {@link BUILD_FOLDER} instead. That allows nothing new, since programs may start from the workspace too.
 */
import path from "node:path";
import type { ResolvedContainerPolicy } from "./run-args.js";
import { CONTAINER_WORKSPACE_MOUNT } from "./types.js";

/** In memory, writable for every user of this one container, outside the workspace, and gone with the container. */
const BUILD_FOLDER = "/omega-build";

/** The variables Go reads, each with the place it gets and the names Go looks at while it is unset: the first with a value counts. */
const BUILD_FOLDER_ENV: readonly {
  readonly name: string;
  readonly value: string;
  readonly otherwise: readonly string[];
}[] = [
  { name: "GOTMPDIR", value: BUILD_FOLDER, otherwise: ["TMPDIR"] },
  { name: "GOCACHE", value: `${BUILD_FOLDER}/go-cache`, otherwise: ["XDG_CACHE_HOME", "HOME"] },
];

/** Every name {@link buildFolderEnvArgs} looks at. */
export const BUILD_FOLDER_ENV_NAMES: ReadonlySet<string> = new Set(
  BUILD_FOLDER_ENV.flatMap(({ name, otherwise }) => [name, ...otherwise]),
);

/** `--read-only` with its two writable places: `/tmp`, and the build folder with four times that room (a small `go test` needs about 110 MB). */
export function readOnlyRootfsArgs(policy: ResolvedContainerPolicy): string[] {
  return [
    "--read-only",
    "--tmpfs",
    `/tmp:rw,size=${policy.tmpfsSize}`,
    "--tmpfs",
    `${BUILD_FOLDER}:rw,exec,nosuid,nodev,size=${policy.tmpfsSize.replace(/^\d+/u, (size) => String(Number(size) * 4))}`,
  ];
}

/**
 * The `--env` arguments that send Go to the build folder. A variable is left out when the image or the call sets it, and
 * when they already send Go's files out of `/tmp` in another way, such as `HOME` in the workspace: that place may be
 * larger, and it may be kept for the next command. `imageEnv` holds the `NAME=value` entries of the image, `callArgs` the
 * call's own `--env` arguments, and `cliEnv` the values of those given by name only.
 */
export function buildFolderEnvArgs(
  imageEnv: readonly string[],
  callArgs: readonly string[],
  cliEnv: NodeJS.ProcessEnv,
): string[] {
  const set = new Map<string, string>();
  for (const entry of [...imageEnv, ...callArgs.filter((arg) => arg !== "--env")]) {
    const end = entry.indexOf("=");
    if (end === -1) set.set(entry, cliEnv[entry] ?? "");
    else set.set(entry.slice(0, end), entry.slice(end + 1));
  }
  return BUILD_FOLDER_ENV.flatMap(({ name, value, otherwise }) => {
    const place = otherwise.map((other) => set.get(other)).find(Boolean);
    return set.has(name) || (place !== undefined && !isInTmp(place))
      ? []
      : ["--env", `${name}=${value}`];
  });
}

/** Whether `place`, seen from the workspace, is `/tmp` or below it. */
function isInTmp(place: string): boolean {
  return `${path.posix.resolve(CONTAINER_WORKSPACE_MOUNT, place)}/`.startsWith("/tmp/");
}
