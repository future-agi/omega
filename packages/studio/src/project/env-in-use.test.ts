// A variable that the shell sets keeps the shell's value, also when the project names it. That value is the one in use, so
// Studio hides it like the one the project gives: in the environment's own list, and in what a real worker's run answers.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";
import { StudioEnvironment } from "./env.js";

const GIVEN = "given-by-the-project-41c7",
  USED = "used-from-the-shell-93e2",
  OTHER = "only-in-the-shell-58b0";

describe("the values Studio hides", () => {
  it.each(["apply", "stage"] as const)(
    "are the project's and the one in use, for each name the project gives (%s)",
    (way) => {
      const target: NodeJS.ProcessEnv = { WAREHOUSE_PASS: USED, SHELL_ONLY: OTHER },
        environment = new StudioEnvironment(target);
      environment[way](
        { WAREHOUSE_PASS: GIVEN, WAREHOUSE_ID: "warehouse-seven" },
        "The project env",
      );
      expect(environment.secretValues().sort()).toEqual([GIVEN, USED, "warehouse-seven"].sort());
      expect(target.WAREHOUSE_PASS).toBe(USED);
    },
  );
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("shows neither of them in what a run answers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-env-in-use-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "warehouse",
      env: "./project.env",
      entries: [{ id: "tell", kind: "workflow", module: "./tell.mjs", export: "workflow" }],
    }),
  );
  await writeFile(path.join(root, "project.env"), `WAREHOUSE_PASS=${GIVEN}\n`);
  await writeFile(
    path.join(root, "tell.mjs"),
    `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
const tell = tool({ name: "tell", description: "Tell what is set.", inputSchema: { type: "object", properties: {} }, execute: async () => ({ told: "it is " + process.env.WAREHOUSE_PASS }) });
export const workflow = defineWorkflow({ id: "tell", name: "Tell", steps: [inputStep("input"), toolStep("tell", tell, { arguments: {} }), outputStep("final")] });
export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
`,
  );
  await mkdir(path.join(root, "node_modules/@omega"), { recursive: true });
  await symlink(
    await realpath(fileURLToPath(new URL("../../../core", import.meta.url))),
    path.join(root, "node_modules/@omega/core"),
    "dir",
  );
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] },
    env: { HOME: root, TMPDIR: root, LANG: "C", WAREHOUSE_PASS: USED },
  });
  cleanups.push(() => host.close());
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const run = await client.run({ entry: "tell", input: {} });
  expect(run.status).toBe("succeeded");
  const read = async (what: string) =>
    (
      await fetch(`${server.url}/studio/v1/runs/${run.id}/${what}`, {
        headers: { authorization: `Bearer ${server.token}` },
      })
    ).text();
  const answer = [JSON.stringify(run), await read("trace-tree"), await read("trace")].join("\n");
  expect(answer).toContain("it is [redacted]");
  for (const value of [GIVEN, USED]) expect(answer).not.toContain(value);
}, 60_000);
