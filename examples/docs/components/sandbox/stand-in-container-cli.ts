// A stand-in for the Docker CLI, for tests and keyless runs of the container examples. It records
// every argv it is called with (and, for `run`, the values of the variables named in `watchEnv`),
// answers `inspect` with "No such container" and `ps` with no containers, and fails every other
// call the way a CLI with no daemon does. No container is ever started. With `networks: true` it
// also creates, inspects and removes networks, so a start that makes its own network first still
// reaches `run`.
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface StandInCli {
  /** Absolute path of the stand-in; pass it as `binaryPath`. */
  readonly path: string;
  /** Every recorded argv, one space-joined line per call. */
  calls(): Promise<string[]>;
  /**
   * The recorded `run` lines, without the per-launch labels, names and file paths. A 64-hex nonce in
   * the name of a network the stand-in created is shown as `<nonce>`.
   */
  runFlags(): Promise<string[]>;
  /** `NAME=value` lines the CLI's own environment held for `watchEnv`, one per `run` call. */
  runEnv(): Promise<string[]>;
  remove(): Promise<void>;
}

export interface StandInCliOptions {
  /**
   * Answer `network create`, `network inspect` and `network rm` as a daemon does: a created network
   * is found by name or ID, with the labels it was created with, until it is removed; after that it
   * is "No such network". Off by default, so every network call fails like any other call.
   */
  readonly networks?: boolean;
}

// The `network` subcommands, in shell builtins only. Each network is two files under `dir`:
// `name-<name>` holds its ID, and `id-<ID>` holds its name and its inspect JSON. Removal empties
// both, so a later lookup by either finds nothing. IDs count up from 1, as 64 hex digits.
function networkAnswers(dir: string): string[] {
  return [
    'if [ "$1" = network ]; then',
    `  nets="${dir}"`,
    "  for target; do :; done",
    "  id=$target",
    '  if [ -s "$nets/name-$target" ]; then read -r id < "$nets/name-$target"; fi',
    '  case "$2" in',
    "    create)",
    '      if [ -s "$nets/name-$target" ]; then echo "Error response from daemon: network with name $target already exists" >&2; exit 1; fi',
    "      shift 2",
    "      labels=",
    '      while [ "$#" -gt 1 ]; do',
    '        if [ "$1" = --label ]; then labels="$labels${labels:+,}\\"${2%%=*}\\":\\"${2#*=}\\""; shift; fi',
    "        shift",
    "      done",
    '      read -r count < "$nets/count"',
    "      count=$((count + 1))",
    '      echo "$count" > "$nets/count"',
    "      id=$(printf '%064x' \"$count\")",
    '      echo "$id" > "$nets/name-$target"',
    '      printf \'%s\\n\' "$target" "{\\"Name\\":\\"$target\\",\\"Id\\":\\"$id\\",\\"Labels\\":{$labels}}" > "$nets/id-$id"',
    '      echo "$target" >> "$nets/created"',
    '      echo "$id"',
    "      exit 0",
    "      ;;",
    "    inspect)",
    '      if [ -s "$nets/id-$id" ]; then { read -r name; read -r json; } < "$nets/id-$id"; printf \'%s\\n\' "$json"; exit 0; fi',
    '      echo "Error: No such network: $target" >&2',
    "      exit 1",
    "      ;;",
    "    rm)",
    '      if [ -s "$nets/id-$id" ]; then read -r name < "$nets/id-$id"; : > "$nets/id-$id"; : > "$nets/name-$name"; echo "$target"; exit 0; fi',
    '      echo "Error: No such network: $target" >&2',
    "      exit 1",
    "      ;;",
    "  esac",
    "fi"
  ];
}

export async function standInContainerCli(
  watchEnv: readonly string[] = [],
  options: StandInCliOptions = {}
): Promise<StandInCli> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "omega-stand-in-cli-")));
  const log = join(dir, "argv.log");
  const envLog = join(dir, "env.log");
  const networkDir = join(dir, "networks");
  const path = join(dir, "docker");
  const envLines = watchEnv.map((name) => `echo "${name}=\${${name}:-}" >> "${envLog}"`).join("\n");
  if (options.networks === true) {
    await mkdir(networkDir);
    await writeFile(join(networkDir, "count"), "0\n");
  }
  await writeFile(
    path,
    [
      "#!/bin/sh",
      `echo "$*" >> "${log}"`,
      `if [ "$1" = run ]; then`,
      envLines || ":",
      "fi",
      `if [ "$1" = inspect ]; then echo "Error: No such container: $4" >&2; exit 1; fi`,
      `if [ "$1" = ps ]; then exit 0; fi`,
      ...(options.networks === true ? networkAnswers(networkDir) : []),
      `echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" >&2`,
      "exit 1",
      ""
    ].join("\n")
  );
  await chmod(path, 0o755);
  const lines = async (file: string) =>
    (await readFile(file, "utf8").catch(() => "")).split("\n").filter((line) => line.length > 0);
  return {
    path,
    calls: () => lines(log),
    runFlags: async () => {
      const created = await lines(join(networkDir, "created"));
      return (await lines(log))
        .filter((line) => line.startsWith("run "))
        .map((line) =>
          line
            .replace(/ --(?:label|name|cidfile) \S+/g, "")
            .replace(/ -v \S+/g, "")
            .replace(/ --network (\S+)/g, (flag: string, name: string) =>
              created.includes(name) ? ` --network ${name.replace(/[a-f0-9]{64}/g, "<nonce>")}` : flag
            )
            .replace(/\s+/g, " ")
            .trim()
        );
    },
    runEnv: () => lines(envLog),
    remove: () => rm(dir, { recursive: true, force: true })
  };
}
