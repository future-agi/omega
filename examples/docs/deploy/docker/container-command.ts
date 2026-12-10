/**
 * What the CLI image runs. The Docker page's "Check that it works" block runs this file: it reads
 * the runtime stage's WORKDIR, ENTRYPOINT and CMD from the repository's Dockerfile and runs that
 * command with the image's /app mapped to the repository root, so CI shows what
 * `docker run --rm omega-cli` prints without building the image. From the repository root:
 *   node --import tsx examples/docs/deploy/docker/container-command.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

export interface Instruction {
  readonly keyword: string;
  readonly value: string;
}

export interface Stage {
  readonly from: string;
  readonly name: string | undefined;
  readonly instructions: readonly Instruction[];
}

/** A Dockerfile's stages, each with its instructions: comments dropped, `\` continuations joined. */
export function readStages(text: string): Stage[] {
  const logical: string[] = [];
  let pending = "";
  for (const raw of text.split(/\r?\n/)) {
    if (pending === "" && (raw.trim() === "" || raw.trim().startsWith("#"))) continue;
    const line = raw.replace(/\s+$/, "");
    if (line.endsWith("\\")) {
      pending += `${line.slice(0, -1).trim()} `;
      continue;
    }
    logical.push(`${pending}${line.trim()}`);
    pending = "";
  }
  const stages: { from: string; name: string | undefined; instructions: Instruction[] }[] = [];
  for (const line of logical) {
    const match = /^(\w+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const keyword = match[1]!.toUpperCase();
    const value = match[2]!.trim();
    if (keyword === "FROM") {
      const from = /^(\S+)(?:\s+AS\s+(\S+))?$/i.exec(value);
      stages.push({ from: from?.[1] ?? value, name: from?.[2], instructions: [] });
    } else {
      stages.at(-1)?.instructions.push({ keyword, value });
    }
  }
  return stages;
}

/** The last value of an instruction in a stage, or undefined. */
export function lastValue(stage: Stage, keyword: string): string | undefined {
  return stage.instructions.filter((instruction) => instruction.keyword === keyword).at(-1)?.value;
}

/** The argv of an exec-form instruction (`["node", "x"]`); undefined for shell form. */
export function execForm(value: string | undefined): string[] | undefined {
  if (value === undefined || !value.startsWith("[")) return undefined;
  const parsed: unknown = JSON.parse(value);
  return Array.isArray(parsed) && parsed.every((word) => typeof word === "string") ? parsed : undefined;
}

/** What the final stage runs when `docker run` gets no arguments: ENTRYPOINT, then CMD. */
export function containerCommand(text = readFileSync(join(REPO, "Dockerfile"), "utf8")) {
  const runtime = readStages(text).at(-1);
  if (runtime === undefined) throw new Error("The Dockerfile has no stage.");
  const entrypoint = execForm(lastValue(runtime, "ENTRYPOINT"));
  const cmd = execForm(lastValue(runtime, "CMD")) ?? [];
  if (entrypoint === undefined) throw new Error("The runtime stage has no exec-form ENTRYPOINT.");
  return { workdir: lastValue(runtime, "WORKDIR"), argv: [...entrypoint, ...cmd] };
}

/** `argv` with each path inside the image's `/app` moved to the same path in `checkout`. */
export function inCheckout(argv: readonly string[], workdir: string, checkout = REPO): string[] {
  const prefix = `${workdir.replace(/\/+$/, "")}/`;
  return argv.map((word) => (word.startsWith(prefix) ? join(checkout, word.slice(prefix.length)) : word));
}

export async function main() {
  const { workdir, argv } = containerCommand();
  if (workdir === undefined) throw new Error("The runtime stage has no WORKDIR.");
  const [program, ...args] = inCheckout(argv, workdir);
  const home = mkdtempSync(join(tmpdir(), "omega-docker-"));
  try {
    // The checkout's root plays the image's WORKDIR (/app), which holds the entrypoint.
    const run = spawnSync(program === "node" ? process.execPath : program!, args, {
      cwd: REPO,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_NO_UPDATE_CHECK: "1",
        NODE_NO_WARNINGS: "1",
        NO_COLOR: "1",
        TERM: "dumb"
      }
    });
    console.log(`$ ${argv.join(" ")}`);
    console.log(run.stdout.replace(/\n+$/, ""));
    return { workdir, argv, status: run.status, stdout: run.stdout };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
