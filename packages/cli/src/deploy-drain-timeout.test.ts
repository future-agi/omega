// `omega deploy --local-docker --drain-timeout <seconds>`: parsed, range-checked before anything runs, and handed to
// the local deployer; it is a local Docker flag only.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEPLOY_FLAGS, deployHelp, localDockerOptions, parseDeployArgs } from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };

describe("omega deploy --drain-timeout", () => {
  it("--drain-timeout sets the container stop timeout and every docker stop --time for that deployment", () => {
    expect(parseDeployArgs(["--local-docker", "--drain-timeout", "45"])).toMatchObject({ target: "local-docker", drainTimeoutSeconds: 45 });
    expect(parseDeployArgs(["--local-docker", "--drain-timeout=3600"])).toMatchObject({ drainTimeoutSeconds: 3600 });
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--drain-timeout", "45"]), resolved)).toMatchObject({ drainTimeoutS: 45 });
    expect(deployHelp()).toContain("--drain-timeout");
    expect(DEPLOY_FLAGS.find((flag) => flag.names[0] === "--drain-timeout")?.value).toBe("<seconds>");
  });

  it("an out-of-range --drain-timeout is refused before docker runs", () => {
    for (const value of ["0", "3601", "-5", "1.5", "abc", "", "1e3"]) {
      expect(() => parseDeployArgs(["--local-docker", "--drain-timeout", value])).toThrow("--drain-timeout must be a whole number of seconds from 1 to 3600");
    }
    expect(() => parseDeployArgs(["--control-plane", "https://cp.example", "--token-file", "t", "--drain-timeout", "30"]))
      .toThrow("--drain-timeout is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--drain-timeout", "30"])).toThrow("--drain-timeout is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["--local-docker", "--name", "app", "--image-uri", `acme/app@sha256:${"a".repeat(64)}`, "--drain-timeout", "30"]))
      .toThrow("--image-uri cannot use build options");
  });

  it("without the flag, the stop timeout stays 30 s", () => {
    const parsed = parseDeployArgs(["--local-docker"]);
    expect(Object.hasOwn(parsed, "drainTimeoutSeconds") && parsed.drainTimeoutSeconds !== undefined).toBe(false);
    expect(Object.hasOwn(localDockerOptions(parsed, resolved), "drainTimeoutS")).toBe(false);
  });
});
