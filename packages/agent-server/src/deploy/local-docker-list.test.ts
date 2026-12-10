import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DockerRunner } from "./docker-runner.js";

// Synthetic fixtures only. The tests-only commit loads on the base: an absent module fails an assertion, never collection.
type Listing = { name: string; prefix: string; revision: number | null; liveRevision: number | null; status: string; port: number | null; url: string | null };
type List = (options: { projectRoot: string; all?: boolean; name?: string; prefix?: string; docker: DockerRunner }) => Promise<readonly Listing[]>;
async function localDockerList(): Promise<List> {
  const modulePath = "./local-docker-list.js";
  const module = existsSync(new URL("./local-docker-list.ts", import.meta.url)) ? await import(modulePath) as Record<string, unknown> : {};
  const fn = Object.hasOwn(module, "localDockerList") ? module.localDockerList : undefined;
  expect(fn, "localDockerList export").toBeTypeOf("function");
  return fn as List;
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(records: readonly { name: string; prefix: string; port: number; current: number | null }[]): string {
  const root = mkdtempSync(path.join(tmpdir(), "local-list-"));
  roots.push(root);
  for (const item of records) {
    const directory = path.join(root, ".omega", "deploy", "local", item.name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: item.name, prefix: item.prefix, port: item.port,
      volume: `${item.prefix}-${item.name}-data`, studio: false, current: item.current, revisions: [] }));
  }
  return root;
}
const row = (prefix: string, name: string, revision: string, state: string, ports = "") => [`${prefix}-${name}-r${revision}`, prefix, name, revision, state, ports].join("\t");
function runner(lines: readonly string[], calls: (readonly string[])[] = []): DockerRunner {
  return async (args) => { calls.push(args); return { code: 0, stdout: lines.join("\n") + "\n", stderr: "" }; };
}

describe("local Docker list", () => {
  it("LDL-01 lists this project's deployments with revision, status, port and URL, sorted by name", async () => {
    const list = await localDockerList();
    const root = project([{ name: "beta", prefix: "omega-deploy", port: 4102, current: 2 }, { name: "alpha", prefix: "omega-deploy", port: 4101, current: 1 }]);
    const result = await list({ projectRoot: root, docker: runner([row("omega-deploy", "beta", "2", "running", "127.0.0.1:4102->8080/tcp"), row("omega-deploy", "alpha", "1", "exited"),
      row("omega-deploy", "other", "1", "running", "127.0.0.1:4999->8080/tcp")]) });
    expect(result.map((item) => item.name)).toEqual(["alpha", "beta"]);
    expect(result[0]).toMatchObject({ revision: 1, liveRevision: null, status: "exited", port: 4101, url: "http://127.0.0.1:4101" });
    expect(result[1]).toMatchObject({ revision: 2, liveRevision: 2, status: "running", port: 4102, url: "http://127.0.0.1:4102" });
  });
  it("LDL-02 all lists every labelled deployment on the host, port read from docker", async () => {
    const list = await localDockerList();
    const result = await list({ projectRoot: project([]), all: true, docker: runner([row("omega-deploy", "zed", "1", "running", "127.0.0.1:4777->8080/tcp"), row("team", "zed", "3", "running", "127.0.0.1:4778->8080/tcp")]) });
    expect(result.map((item) => `${item.prefix}/${item.name}`)).toEqual(["omega-deploy/zed", "team/zed"]);
    expect(result[1]).toMatchObject({ revision: 3, port: 4778, url: "http://127.0.0.1:4778" });
  });
  it("LDL-03 a recorded deployment with no container shows status none", async () => {
    const list = await localDockerList();
    const result = await list({ projectRoot: project([{ name: "gone", prefix: "omega-deploy", port: 4300, current: null }]), docker: runner([]) });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ name: "gone", revision: null, liveRevision: null, status: "none", port: 4300 });
  });
  it("LDL-04 docker gets label filters only, as an argv array, and never a mutating verb", async () => {
    const list = await localDockerList();
    const calls: (readonly string[])[] = [];
    await list({ projectRoot: project([]), all: true, name: "alpha", prefix: "team", docker: runner([], calls) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 2)).toEqual(["ps", "-a"]);
    expect(calls[0]).toEqual(expect.arrayContaining(["label=org.omega.deploy.managed=local-docker", "label=org.omega.deploy.name=alpha", "label=org.omega.deploy.prefix=team"]));
    expect(calls[0]!.some((arg) => ["rm", "stop", "start", "kill", "run"].includes(arg))).toBe(false);
  });
  it("LDL-05 a docker failure is an error, not an empty list", async () => {
    const list = await localDockerList();
    await expect(list({ projectRoot: project([]), all: true, docker: async () => ({ code: 1, stdout: "", stderr: "daemon down" }) })).rejects.toThrow(/docker/i);
  });
  it("LDL-06 a container without a numeric revision label is ignored", async () => {
    const list = await localDockerList();
    const result = await list({ projectRoot: project([]), all: true, docker: runner([row("omega-deploy", "front", "", "running"), row("omega-deploy", "app", "1", "running")]) });
    expect(result.map((item) => item.name)).toEqual(["app"]);
  });
});
