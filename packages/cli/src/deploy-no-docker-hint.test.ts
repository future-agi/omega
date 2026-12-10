// `omega deploy --local-docker` on a machine with no Docker (release-candidate walk, gap G8): the error names the local
// path that needs no Docker, and the help says in its first lines that --local-docker needs Docker. No Docker is run:
// OMEGA_DOCKER_BIN names a file that does not exist, so the first docker call fails as `spawn docker ENOENT` did.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const HINT = "To run locally without Docker: omega serve --project <dir> (or omega dev)";
const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("omega deploy --local-docker with no Docker", () => {
  it("adds the no-Docker local path to the could-not-run-docker error, exit 1", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-deploy-no-docker-")); dirs.push(root);
    const project = path.join(root, "sample-project");
    await cp(FIXTURE, project, { recursive: true });
    vi.stubEnv("HOME", root);
    vi.stubEnv("OMEGA_HOME", path.join(root, ".omega-home"));
    vi.stubEnv("OMEGA_DOCKER_BIN", path.join(root, "no-docker-here"));
    const out: string[] = [], err: string[] = [];
    const code = await deployCommand(["--local-docker", "--project", project, "--name", "sample-project"],
      { print: (line) => out.push(line), printError: (line) => err.push(line), env: {} });
    expect(code).toBe(1);
    const text = err.join("\n");
    expect(text).toContain("Is Docker installed and running?");
    expect(err).toContain(HINT);
  });

  it("says in the help's first lines that --local-docker needs Docker, and names the no-Docker path", () => {
    // Lines 0-2 are the usage (deploy, import, frameworks); the next line says it.
    const lines = deployHelp().split("\n");
    expect(lines[3]).toBe(`--local-docker needs Docker on this machine. ${HINT}.`);
  });
});
