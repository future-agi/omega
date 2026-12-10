// `omega deploy rotate-token --local-docker`: the CLI form. The deployer is replaced by a synthetic seam; its own
// behaviour (the new container, the served-token check, the restore) is in agent-server's local-docker-rotate-token.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ rotate: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, rotateLocalDockerToken: local.rotate };
});

const TOKEN = "rotated-token-value-ABCDEFGHIJKLMNOPQRSTUVWXYZ0";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-rotate-cli-"));
  local.rotate.mockReset();
  local.rotate.mockImplementation(async (options: { log?: (line: string) => void }) => {
    options.log?.("Stopping revision 1 (it drains: in-flight runs get 30 s)");
    return { name: "sample", revision: 1, url: "http://127.0.0.1:18100", container: "omega-deploy-sample-r1", tokenFile: path.join(dir, "token"), managed: false };
  });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];

describe("omega deploy rotate-token --local-docker (CLI)", () => {
  it("ROTATE-LOCAL-NEEDS-YES: refused without --yes before the deployer runs, then rotates with it", async () => {
    expect(parseDeployArgs(["rotate-token", ...FLAGS()], "/", {})).toMatchObject({ action: "rotate-token", target: "local-docker", name: "sample" });
    const refused = capture();
    expect(await deployCommand(["rotate-token", ...FLAGS()], refused.io)).toBe(1);
    expect(refused.err.join("\n")).toContain("Repeat with --yes to confirm.");
    expect(local.rotate).not.toHaveBeenCalled();
    const run = capture();
    expect(await deployCommand(["rotate-token", ...FLAGS(), "--yes", "--prefix", "omega-deploy", "--timeout", "7"], run.io)).toBe(0);
    expect(local.rotate).toHaveBeenCalledTimes(1);
    expect(local.rotate.mock.calls[0]![0]).toMatchObject({ projectPath: dir, name: "sample", prefix: "omega-deploy", healthTimeoutMs: 7000 });
    expect(run.out.at(-1)).toBe(`Rotated the access token of sample: revision 1 serves the new token at http://127.0.0.1:18100; the old one is refused. Saved to ${path.join(dir, "token")}`);
  });

  it("ROTATE-LOCAL-NEVER-PRINTS-VALUE: the CLI prints the token file's path, never a token, in text and JSON", async () => {
    const run = capture(), json = capture();
    expect(await deployCommand(["rotate-token", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(await deployCommand(["rotate-token", ...FLAGS(), "--yes", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ deployment: "sample", revision: 1, url: "http://127.0.0.1:18100", tokenFile: path.join(dir, "token"), rotated: true });
    expect([...run.out, ...run.err, ...json.out, ...json.err].join("\n")).not.toContain(TOKEN);
  });

  it("a refusal or failure from the deployer prints as it is and exits 1; options a rotation cannot use are refused", async () => {
    const { LocalDeployError } = await import("@omega/agent-server");
    local.rotate.mockRejectedValueOnce(new LocalDeployError("Revision 1 of sample did not become healthy: timeout Revision 1 is serving again."));
    const failed = capture();
    expect(await deployCommand(["rotate-token", ...FLAGS(), "--yes"], failed.io)).toBe(1);
    expect(failed.err.join("\n")).toContain("Revision 1 of sample did not become healthy");
    for (const flag of [["--port", "8123"], ["--env", "A=b"], ["--secret", "A"], ["--no-studio"], ["--keep-data"]]) {
      expect(() => parseDeployArgs(["rotate-token", ...FLAGS(), "--yes", ...flag], "/", {}), flag[0]).toThrow("rotate-token --local-docker");
    }
    expect(deployHelp()).toContain("omega deploy rotate-token --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--timeout <seconds>] --yes [--json]");
  });
});
