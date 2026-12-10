// `omega deploy --local-docker --run-store postgres`: parsed, validated before anything runs, and handed to the local deployer.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEPLOY_FLAGS, deployCommand, deployHelp, localDockerOptions, parseDeployArgs } from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
const IMAGE = `acme/app@sha256:${"a".repeat(64)}`;

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

describe("omega deploy --run-store", () => {
  it("--run-store postgres gives runStore { kind: postgres } in the deploy options", () => {
    const parsed = parseDeployArgs(["--local-docker", "--run-store", "postgres"]);
    expect(parsed).toMatchObject({ target: "local-docker", runStore: "postgres" });
    expect(localDockerOptions(parsed, resolved)).toMatchObject({ runStore: { kind: "postgres" } });
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--run-store=postgres", "--managed"]), resolved)).toMatchObject({ runStore: { kind: "postgres" } });
    expect(deployHelp()).toContain("--run-store");
    expect(DEPLOY_FLAGS.find((flag) => flag.names[0] === "--run-store")?.value).toBe("<sqlite|postgres>");
  });

  it("the default stays sqlite: without the flag the deployer is not told a run store", () => {
    const options = localDockerOptions(parseDeployArgs(["--local-docker"]), resolved);
    expect(Object.hasOwn(options, "runStore")).toBe(false);
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--run-store", "sqlite"]), resolved)).toMatchObject({ runStore: { kind: "sqlite" } });
  });

  it("--image-uri takes --run-store postgres and --watch carries it to every redeploy", () => {
    expect(parseDeployArgs(["--local-docker", "--name", "app", "--image-uri", IMAGE, "--run-store", "postgres"])).toMatchObject({ imageUri: IMAGE, runStore: "postgres" });
    const watch = parseDeployArgs(["--local-docker", "--unmanaged", "--watch", "--run-store", "postgres"]);
    expect(watch).toMatchObject({ watch: true, runStore: "postgres" });
    expect(localDockerOptions(watch, resolved)).toMatchObject({ runStore: { kind: "postgres" } });
  });

  it.each(["mysql", "Postgres", "", "postgres://x@y/z"])("an unknown --run-store %j is a usage error, exit 2", async (value) => {
    const { io, err, out } = capture();
    expect(await deployCommand(["--local-docker", "--run-store", value], io)).toBe(2);
    expect(err.join("\n")).toMatch(/--run-store must be sqlite or postgres/);
    expect(out).toEqual([]);
  });

  it("--run-store is a local Docker flag only", async () => {
    const { io, err } = capture();
    expect(await deployCommand(["--control-plane", "https://cp.example", "--token-file", "t", "--run-store", "postgres"], io)).toBe(2);
    expect(err.join("\n")).toMatch(/--run-store is for omega deploy --local-docker/);
    const teardown = capture();
    expect(await deployCommand(["teardown", "--local-docker", "--run-store", "postgres"], teardown.io)).toBe(2);
    expect(teardown.err.join("\n")).toMatch(/--run-store is for omega deploy --local-docker/);
  });
});
