// `omega deploy --local-docker --memory <size> --cpus <n>`: parsed and checked before anything runs, handed to the local
// deployer; local Docker flags only, like --drain-timeout.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEPLOY_FLAGS, deployHelp, localDockerOptions, parseDeployArgs } from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
const IMAGE = `acme/app@sha256:${"a".repeat(64)}`;

describe("omega deploy --memory and --cpus", () => {
  it("--memory and --cpus are parsed and handed to the local deployer", () => {
    const parsed = parseDeployArgs(["--local-docker", "--memory", "512m", "--cpus", "1.5"]);
    expect(parsed).toMatchObject({ target: "local-docker", memorySize: "512m", cpuLimit: 1.5 });
    expect(localDockerOptions(parsed, resolved)).toMatchObject({ memory: "512m", cpus: 1.5 });
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--memory=2g", "--cpus=2"]), resolved)).toMatchObject({ memory: "2g", cpus: 2 });
    expect(deployHelp()).toContain("--memory"); expect(deployHelp()).toContain("--cpus");
    expect(DEPLOY_FLAGS.find((flag) => flag.names[0] === "--memory")?.value).toBe("<size>");
    expect(DEPLOY_FLAGS.find((flag) => flag.names[0] === "--cpus")?.value).toBe("<n>");
  });

  it("an invalid --memory or --cpus is refused before docker runs", () => {
    for (const value of ["", "0", "0m", "512", "1.5g", "-1g", "1gb", "12 m", "m"]) {
      expect(() => parseDeployArgs(["--local-docker", "--memory", value]), value).toThrow("--memory must be a whole number with b, k, m or g");
    }
    for (const value of ["0", "-1", "abc", "", "1e3", "1001", "0x10", "1,5", "Infinity"]) {
      expect(() => parseDeployArgs(["--local-docker", "--cpus", value]), value).toThrow("--cpus must be a decimal above 0");
    }
  });

  it("they are local Docker flags: refused with --control-plane, other verbs, --image-uri and rollback", () => {
    for (const flag of [["--memory", "1g"], ["--cpus", "1"]]) {
      expect(() => parseDeployArgs(["--control-plane", "https://cp.example", "--token-file", "t", ...flag])).toThrow("is for omega deploy --local-docker");
      expect(() => parseDeployArgs(["teardown", "--local-docker", ...flag])).toThrow("is for omega deploy --local-docker");
      expect(() => parseDeployArgs(["--local-docker", "--name", "app", "--image-uri", IMAGE, ...flag])).toThrow("--image-uri cannot use build options");
      expect(() => parseDeployArgs(["rollback", "2", "--local-docker", "--name", "app", "--yes", ...flag], "/", {})).toThrow("is for omega deploy --local-docker");
    }
  });

  it("without the flags nothing is passed on", () => {
    const parsed = parseDeployArgs(["--local-docker"]);
    expect(Object.hasOwn(parsed, "memorySize")).toBe(false); expect(Object.hasOwn(parsed, "cpuLimit")).toBe(false);
    const options = localDockerOptions(parsed, resolved);
    expect(Object.hasOwn(options, "memory")).toBe(false); expect(Object.hasOwn(options, "cpus")).toBe(false);
  });
});
