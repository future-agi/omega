/**
 * @module harness-os/sandbox-docker/build-folder
 *
 * The writable places of a container whose root filesystem is read-only, and the variables that send Go to the one
 * programs may start from. Docker mounts `/tmp` without permission to run programs, while `go test` and `go run` start
 * what they have just built from a temporary folder and from Go's build cache. `/tmp` keeps that protection: Go gets
 * {@link BUILD_FOLDER} instead. That allows nothing new, since programs may start from the workspace too.
 */
import type { ResolvedContainerPolicy } from "./run-args.js";

/** In memory, writable for every user of this one container, outside the workspace, and gone with the container. */
const BUILD_FOLDER = "/omega-build";

/** The variables Go reads, each with the place it gets. */
const BUILD_FOLDER_ENV: readonly (readonly [name: string, value: string])[] = [
  ["GOTMPDIR", BUILD_FOLDER],
  ["GOCACHE", `${BUILD_FOLDER}/go-cache`],
];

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
 * The `--env` arguments for the build folder, without the names the image sets. Put them before the caller's own: the
 * runtime takes the last value of a name, so what the caller sets wins.
 */
export function buildFolderEnvArgs(imageNames: ReadonlySet<string> = new Set()): string[] {
  return BUILD_FOLDER_ENV.flatMap(([name, value]) =>
    imageNames.has(name) ? [] : ["--env", `${name}=${value}`],
  );
}
