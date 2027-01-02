/**
 * SEEDING AND PROVING THE MOUNT-FREE DOCKER SMOKE CONTAINER (GATE-CT-001).
 *
 * `omega bench docker-smoke` is documented as "prove Docker benchmark sandbox execution with a
 * temporary task". It used to prove it against a workspace that no longer exists: a bind-mounted
 * container, where the generated task directory appeared at the container workdir and a file the
 * container wrote appeared back on the host.
 *
 * The public-alpha workspace is deliberately NOT that container. `docker-workspace.ts` starts a
 * pinned prebuilt image with no volumes and no mounts, and asserts that shape after create — the
 * comment on `start()` says why: "task.taskDir is private verification input and may contain solutions or
 * withheld verification inputs. The public-alpha agent workspace comes only from the pinned image." A real graded
 * run therefore never shares the verifier's directory with the agent, and verification has its own pristine
 * host path (`validateTerminalBenchTask` with `pristineGrade`).
 *
 * So the smoke has to put its own synthetic fixture INSIDE the container over the workspace's own
 * file bridge, and prove the round trip by reading it back out — instead of asserting a bind mount
 * the design removed on purpose. Nothing here is a grading path: the fixture is the public
 * "write omega into answer.txt" task this command generates for itself.
 *
 * It also fails EARLY and by name on the one image prerequisite the Terminal-Bench contract imposes:
 * `validateTerminalBenchTask` grades with `bash run-tests.sh`, so an image with no `bash` (a bare
 * `alpine`, for instance) cannot execute the smoke at all. Saying that up front is the difference
 * between a named missing prerequisite and an exit 127 from inside a container.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

/** The subset of the Docker workspace this fixture needs; keeps the module testable without Docker. */
export interface DockerSmokeSandbox {
  run(command: {
    command: string;
    args: string[];
    cwd?: string;
    timeoutMs?: number;
  }): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  writeFile(filePath: string, content: string): Promise<void>;
  readFile(filePath: string): Promise<string>;
}

/** What the container proved, reported verbatim in the smoke receipt. */
export interface DockerSmokeContainerProof {
  /** Files this command placed in the container over the workspace's file bridge. */
  readonly seeded: readonly string[];
  /** Did reading `answer.txt` back out of the container return what was written into it? */
  readonly roundTripPassed: boolean;
  /** What the read actually returned — empty when the read itself failed. */
  readonly answer: string;
}

/** The shell Terminal-Bench grades with. Fixed by `validateTerminalBenchTask`, not by this command. */
const GRADER_SHELL = "bash";

/**
 * Refuse before starting work when the pinned image cannot run the verifier, naming the prerequisite
 * and the images that satisfy it. This is the acceptance's "explain the exact missing prerequisite"
 * half, and it never builds or pulls anything to fix the problem itself.
 */
export async function assertDockerSmokeGraderShell(sandbox: DockerSmokeSandbox, image: string): Promise<void> {
  let probe: { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
  try {
    probe = await sandbox.run({ command: GRADER_SHELL, args: ["-lc", "printf ok"], timeoutMs: 30_000 });
  } catch (error) {
    throw new Error(
      `prebuilt image ${image} could not run ${GRADER_SHELL}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (probe.exitCode === 0 && probe.stdout.trim() === "ok") {
    return;
  }
  throw new Error(
    `prebuilt image ${image} has no ${GRADER_SHELL} on PATH, so the smoke cannot be graded: ` +
    `Terminal-Bench runs '${GRADER_SHELL} run-tests.sh' inside the container. ` +
    `Re-run with an image that provides ${GRADER_SHELL} (for example --image node:22.18.0 or ` +
    `--image debian:bookworm-slim). Nothing was built and nothing was pulled.`
  );
}

/**
 * Copy the generated fixture's own grader and starting answer into the container, then read the
 * answer back. The container gets exactly the two public files it needs, never the task directory.
 */
export async function proveDockerSmokeContainer(input: {
  readonly sandbox: DockerSmokeSandbox;
  readonly taskDir: string;
  readonly expectedAnswer: string;
}): Promise<DockerSmokeContainerProof> {
  const runTests = await readFile(path.join(input.taskDir, "run-tests.sh"), "utf8");
  await input.sandbox.writeFile("run-tests.sh", runTests);
  await input.sandbox.writeFile("answer.txt", input.expectedAnswer);

  let answer = "";
  try {
    answer = await input.sandbox.readFile("answer.txt");
  } catch {
    answer = "";
  }
  return {
    seeded: ["run-tests.sh", "answer.txt"],
    roundTripPassed: answer === input.expectedAnswer,
    answer
  };
}
