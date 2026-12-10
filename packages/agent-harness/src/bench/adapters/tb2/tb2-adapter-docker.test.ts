import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentTaskResult } from "../../../agent/contract.js";
import { createTb2Adapter, tb2SandboxFor } from "./adapter.js";
import { dockerExec, dockerRemove, runDocker, sanitizeDockerName } from "./docker.js";

/**
 * The TB2 adapter end to end on a REAL container, with a Terminal-Bench-shaped task directory
 * (task.toml, instruction.md, tests/test.sh, reward written to /logs/verifier/reward.txt). The public
 * 89-task dataset is not on every host, so the task here is generated, but every step the adapter
 * takes is the real one: list, prepare (docker run), the agent acting through the container sandbox,
 * score (docker cp of the pristine tests, run the verifier, read the reward file) and cleanup.
 *   OMEGA_TB2_DOCKER=1 pnpm --filter @omega/agent-harness exec vitest run src/bench/adapters/tb2/tb2-adapter-docker.test.ts
 */
const RUN = process.env["OMEGA_TB2_DOCKER"] === "1";
const IMAGE = "debian:stable-slim";
const RESULT = { taskId: "x", status: "completed" } as unknown as AgentTaskResult;

let dataset: string;
beforeAll(async () => {
  dataset = await mkdtemp(join(tmpdir(), "omega-tb2-dataset-"));
  const task = async (id: string, verifier: string, extraToml = ""): Promise<void> => {
    const dir = join(dataset, id);
    await mkdir(join(dir, "tests"), { recursive: true });
    await writeFile(
      join(dir, "task.toml"),
      `schema_version = "1.1"\n[task]\nname = "terminal-bench/${id}"\n[metadata]\ndifficulty = "easy"\ncategory = "files"\n[environment]\ndocker_image = "${IMAGE}"\n[agent]\ntimeout_sec = 120.0\n[verifier]\ntimeout_sec = 60.0\n${extraToml}`
    );
    await writeFile(join(dir, "instruction.md"), `Write the word done into /app/out.txt (${id}).\n`);
    await writeFile(join(dir, "tests", "test.sh"), verifier);
  };
  await task("write-done", '#!/bin/bash\nmkdir -p /logs/verifier\nif [ "$(cat /app/out.txt 2>/dev/null)" = "done" ]; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; fi\n');
  await task("no-reward", "#!/bin/bash\nexit 0\n");
});
afterAll(async () => {
  await rm(dataset, { recursive: true, force: true });
});

describe.skipIf(!RUN)("tb2 adapter on a real container", () => {
  it("lists the tasks with their metadata and timeouts", async () => {
    const tasks = await createTb2Adapter().listTasks({ datasetPath: dataset });
    expect(tasks.map((task) => task.id)).toEqual(["no-reward", "write-done"]);
    expect(tasks[1]).toMatchObject({ title: "terminal-bench/write-done", tags: ["files", "easy"], timeoutMs: 120_000 });
    expect(tasks[1]!.meta).toMatchObject({ dockerImage: IMAGE, verifierTimeoutSec: 60 });
    expect(await createTb2Adapter().listTasks({ datasetPath: dataset, taskIds: ["no-reward"], limit: 1 })).toHaveLength(1);
  });

  it("scores a pass only after the agent really did the work in the container, and a fail when it did not", async () => {
    const adapter = createTb2Adapter();
    const [, task] = await adapter.listTasks({ datasetPath: dataset });
    const containers: string[] = [];
    try {
      for (const doWork of [true, false]) {
        const prepared = await adapter.prepare(task!, { runId: `l04${doWork}`, trialIndex: doWork ? 0 : 1, workdirRoot: await mkdtemp(join(tmpdir(), "omega-tb2-work-")) });
        const name = (prepared.input.metadata as { tb2Container: string }).tb2Container;
        containers.push(name);
        expect(name).toBe(`omega-tb2-write-done-t${doWork ? 0 : 1}-l04${doWork}`.slice(0, 200));
        expect(prepared.input.goal).toContain("/app/out.txt");
        const running = await runDocker(["inspect", "--format", "{{.State.Running}}", name], 30_000);
        expect(running.stdout.trim()).toBe("true");
        // Real TB2 images ship /app (the container workdir); the stand-in image does not.
        expect((await dockerExec(name, ["mkdir", "-p", "/app"], 30_000)).exitCode).toBe(0);
        if (doWork) {
          const sandbox = tb2SandboxFor(prepared.input, "/tmp");
          const wrote = await sandbox.run({ command: "sh", args: ["-c", "printf done > /app/out.txt"], timeoutMs: 30_000 });
          expect(wrote.exitCode).toBe(0);
        }
        const score = await prepared.score(RESULT);
        expect(score.pass).toBe(doWork);
        expect(score.details).toMatchObject({ rewardRaw: doWork ? "1" : "0", testExitCode: 0 });
        await prepared.cleanup?.();
        const gone = await runDocker(["ps", "-a", "--quiet", "--filter", `name=^${name}$`], 30_000);
        expect(gone.stdout.trim()).toBe("");
      }
    } finally {
      for (const name of containers) await dockerRemove(name);
    }
  }, 300_000);

  it("scores a verifier that never writes a reward as a verifier error, not a pass", async () => {
    const adapter = createTb2Adapter();
    const task = (await adapter.listTasks({ datasetPath: dataset })).find((candidate) => candidate.id === "no-reward")!;
    const prepared = await adapter.prepare(task, { runId: "l04noreward", trialIndex: 0, workdirRoot: await mkdtemp(join(tmpdir(), "omega-tb2-work-")) });
    try {
      const score = await prepared.score(RESULT);
      expect(score).toMatchObject({ pass: false, grader: "tb2-verifier-error" });
      expect(score.reason).toMatch(/reward file missing/);
    } finally {
      await prepared.cleanup?.();
    }
  }, 300_000);

  it("refuses a task whose pristine tests directory is missing: the copy fails and the score says so", async () => {
    const adapter = createTb2Adapter();
    const dir = join(dataset, "broken-tests");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "task.toml"), `[environment]\ndocker_image = "${IMAGE}"\n`);
    await writeFile(join(dir, "instruction.md"), "x\n");
    const task = (await adapter.listTasks({ datasetPath: dataset })).find((candidate) => candidate.id === "broken-tests")!;
    const prepared = await adapter.prepare(task, { runId: "l04broken", trialIndex: 0, workdirRoot: await mkdtemp(join(tmpdir(), "omega-tb2-work-")) });
    try {
      const score = await prepared.score(RESULT);
      expect(score).toMatchObject({ pass: false, grader: "tb2-verifier-error" });
      expect(score.reason).toMatch(/docker cp tests failed/);
    } finally {
      await prepared.cleanup?.();
    }
  }, 300_000);

  it("fails prepare with the docker error, leaving no container, when the image cannot be started", async () => {
    const adapter = createTb2Adapter();
    const dir = join(dataset, "bad-image");
    await mkdir(join(dir, "tests"), { recursive: true });
    await writeFile(join(dir, "task.toml"), `[environment]\ndocker_image = "omega-el-l04.invalid/none:0"\n`);
    await writeFile(join(dir, "instruction.md"), "x\n");
    const task = (await adapter.listTasks({ datasetPath: dataset })).find((candidate) => candidate.id === "bad-image")!;
    await expect(adapter.prepare(task, { runId: "l04bad", trialIndex: 0, workdirRoot: await mkdtemp(join(tmpdir(), "omega-tb2-work-")) })).rejects.toThrow(
      /docker run failed for TB2 task "bad-image"/
    );
    const left = await runDocker(["ps", "-a", "--quiet", "--filter", `name=${sanitizeDockerName("omega-tb2-bad-image")}`], 30_000);
    expect(left.stdout.trim()).toBe("");
  }, 300_000);

  it("runDocker captures a nonzero exit and a timeout instead of throwing", async () => {
    const failed = await dockerExec("omega-el-l04-no-such-container", ["true"], 30_000);
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toMatch(/No such container/i);
    const slow = await runDocker(["run", "--rm", IMAGE, "sleep", "30"], 1_500);
    expect(slow.timedOut).toBe(true);
  }, 120_000);
});
