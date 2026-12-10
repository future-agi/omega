// Real page deploy/redeploy commands; cloud Docker only: OMEGA_DOCS_DOCKER=1 node --import tsx --test examples/docs/deploy/your-own-container/redeploy.docker.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { after, before, test } from "node:test";
const root = fileURLToPath(new URL("../../../../", import.meta.url)), cli = path.join(root, "packages/cli/dist/index.js");
const wanted = process.env.OMEGA_DOCS_DOCKER === "1", dockerUp = wanted && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const skip = !wanted ? "set OMEGA_DOCS_DOCKER=1" : !dockerUp ? "no Docker daemon" : undefined;
const page = () => readFileSync(path.join(root, "docs/public-docs/deploy/your-own-container.md"), "utf8");
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
let work = "", registry = "", env: NodeJS.ProcessEnv, projectReady = false; const images = new Set<string>();
const docker = (args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 1_800_000, maxBuffer: 16 * 1024 * 1024 });
const shell = (cmd: string) => spawnSync("sh", ["-c", cmd], { cwd: work, env, encoding: "utf8", timeout: 1_800_000, maxBuffer: 16 * 1024 * 1024 });
function command(setting: string) {
  const fences = [...page().matchAll(/```bash[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((s) => s.split("\n")[0]!.startsWith("omega deploy --project ./container-agent --local-docker") && s.includes(`FIXTURE_SETTING=${setting}`));
  assert.equal(fences.length, 1); return fences[0]!.replace(/\\\r?\n\s*/g, " ").trim();
}
before(async () => {
  if (skip !== undefined) return;
  mkdirSync(path.join(root, ".omega"), { recursive: true }); work = mkdtempSync(path.join(root, ".omega", "docs-container-"));
  for (const folder of ["home", "bin", "container-agent"]) mkdirSync(path.join(work, folder));
  env = { ...process.env, HOME: path.join(work, "home"), PATH: `${path.join(work, "bin")}:${process.env.PATH ?? ""}`, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  writeFileSync(path.join(work, "bin", "omega"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
  registry = `omega-docs-${path.basename(work)}`; assert.equal(docker(["run", "-d", "--name", registry, "-p", "127.0.0.1::5000", "registry:2"]).status, 0, "start registry");
  const published = docker(["port", registry, "5000/tcp"]); assert.equal(published.status, 0); const port = published.stdout.trim().split(":").at(-1)!;
  let ready = false; for (let i = 0; i < 60; i++) { if ((await fetch(`http://127.0.0.1:${port}/v2/`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined))?.status === 200) { ready = true; break; } await setTimeout(500); } assert.ok(ready, "registry ready");
  const ref = `127.0.0.1:${port}/omega-docs-container:${process.pid}`; images.add(ref);
  assert.equal(docker(["build", "--target", "smoke", "-t", ref, path.join(root, "packages/studio-adapter-bridge/fixtures/container-go")]).status, 0, "build non-root-compatible fixture");
  assert.equal(docker(["push", ref]).status, 0, "push fixture"); const inspected = docker(["image", "inspect", "--format", "{{json .RepoDigests}}", ref]); assert.equal(inspected.status, 0);
  const digest = (JSON.parse(inspected.stdout) as string[]).find((s) => s.startsWith(`127.0.0.1:${port}/omega-docs-container@sha256:`)); assert.ok(digest); assert.match(digest, /@sha256:[a-f0-9]{64}$/);
  const manifestFence = JSON.parse(readFileSync(new URL("./container-agent.json", import.meta.url), "utf8")); assert.ok(manifestFence.bridge?.image && Array.isArray(manifestFence.entries)); // the page includes this file
  assert.deepEqual(manifestFence.bridge.command, ["/opt/container-go/bridge"]); assert.deepEqual(manifestFence.entries, []); manifestFence.bridge.image = digest;
  writeFileSync(path.join(work, "container-agent", "omega.studio.json"), JSON.stringify(manifestFence)); projectReady = true;
});
after(() => {
  const torn = projectReady ? shell("omega deploy teardown --project ./container-agent --local-docker --name container-agent --yes") : undefined;
  if (registry) docker(["rm", "-f", "-v", registry]); for (const image of [...images].reverse()) docker(["image", "rm", "-f", image]);
  if (work) rmSync(work, { recursive: true, force: true }); if (torn) assert.equal(torn.status, 0, "deployment teardown succeeds");
});
test("your-own-container: first deploy, identical repeat, changed setting", { skip, timeout: 3_600_000 }, () => {
  const deploy = (cmd: string) => { const result = shell(cmd); let value; try { value = JSON.parse(result.stdout); } catch { /* exit assertion precedes the JSON contract */ } if (typeof value?.image === "string") images.add(value.image); assert.equal(result.status, 0, "page deploy exits successfully"); assert.ok(value, "deploy emits JSON"); return value; };
  const firstCommand = command("one"), first = deploy(firstCommand); assert.equal(first.revision, 1); assert.equal(typeof first.image, "string"); assert.equal(typeof first.container, "string");
  const repeat = deploy(firstCommand); assert.equal(repeat.revision, 1); assert.equal(repeat.image, first.image); assert.equal(repeat.container, first.container);
  const changed = deploy(command("two")); assert.equal(changed.revision, 2);
});
