import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployCommand, managementUsage } from "./deploy-command.js";

const agent = vi.hoisted(() => ({ read: vi.fn(), sizes: vi.fn() }));
vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  readLocalRecord: agent.read,
  localDockerSizes: agent.sizes
}));

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(tmpdir(), "omega-local-management-environments-"));
  agent.read.mockImplementation((_root, name) => {
    if (name === "api") return { name, port: 18100, current: 1, studio: true };
    if (name === "api-staging") return { name, port: 18101, current: 1, studio: true, environmentOf: "api", environment: "staging" };
  });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function run(...args: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { env: {}, print: (line) => out.push(line), printError: (line) => err.push(line) });
  return { code, out, err };
}

it("open prints the selected environment URL instead of the base URL", async () => {
  expect(await run("open", "--local-docker", "--project", root, "--name", "api", "--env-name", "staging", "--print"))
    .toEqual({ code: 0, out: ["http://127.0.0.1:18101/studio"], err: [] });
});

it("open refuses a bare key that belongs to an environment", async () => {
  const { code, out, err } = await run("open", "--local-docker", "--project", root, "--name", "api-staging", "--print");
  expect(code).not.toBe(0);
  expect(out).toEqual([]);
  expect(err.join("\n")).toContain("Run again with --name api --env-name staging");
});

it("sizes reads the environment's limits using the project name by default", async () => {
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "api" }));
  agent.sizes.mockResolvedValue({ host: { cpus: 8, memoryBytes: 8 * 1024 ** 3 }, deployment: { name: "api-staging", revision: 1, memory: "1g" } });
  expect(await run("sizes", "--local-docker", "--project", root, "--env-name", "staging")).toEqual({
    code: 0, out: ["Docker host: 8 CPUs, 8 GiB memory", "api-staging revision 1: --memory 1g no CPU limit"], err: []
  });
  expect(agent.sizes).toHaveBeenCalledWith({ projectRoot: root, name: "api-staging" });
});

it("sizes lists the selector on the local synopsis only", async () => {
  const local = "omega deploy sizes --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]";
  const { code, out, err } = await run("sizes", "--help");
  expect({ code, err }).toEqual({ code: 0, err: [] });
  expect(out.join("\n")).toContain(local);
  const [remote, localUsage] = managementUsage("sizes").split("\n");
  expect(remote).not.toContain("--env-name");
  expect(localUsage?.trim()).toBe(local);
});
