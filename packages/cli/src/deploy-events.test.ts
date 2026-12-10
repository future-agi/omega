// No Docker or network: exercise the existing command with a scripted deployLocalDocker.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, type DeployCommandIo } from "./deploy-command.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(), deployLocalDocker: vi.fn()
}));

type Event = Parameters<NonNullable<DeployCommandIo["onDeploy"]>>[0];
const ROOT = "/unit-fixture/whole-project";
const PRIVATE = "synthetic-only-token /unit-private/token-file raw-Docker-diagnostic";
const URL = "http://127.0.0.1:4231";
const result = {
  name: "whole-project", revision: 1, previousRevision: null, url: URL, port: 4231,
  container: "fixture", image: "fixture", volume: "fixture", tokenFile: "/unit-private/token-file",
  studioUrl: `${URL}/`, runtimeImage: "fixture", runtimeBuilt: false, entries: [], dependencies: null,
  bundle: { files: 1, sha256: "0".repeat(64), contentSha256: "1".repeat(64), excluded: [] },
  sbom: {}
} as unknown as server.LocalDeployment;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(server.checkDeployProject).mockReturnValue({
    root: ROOT, name: "whole-project", source: "init", manifestPath: `${ROOT}/omega.agent.json`,
    entries: [{ id: "agent", kind: "agent", module: "./agent.ts" }],
    thirdPartyDependencies: [], build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
  });
  vi.mocked(server.deployLocalDocker).mockImplementation(async (options) => {
    const progress = (options as typeof options & { onPhase?: (phase: string) => void }).onPhase;
    progress?.("bundling");
    options.log?.(PRIVATE);
    progress?.("building");
    progress?.("health");
    return result;
  });
});
afterEach(() => vi.restoreAllMocks());

function capture() {
  const events: Event[] = [], out: string[] = [], err: string[] = [];
  const io: DeployCommandIo = {
    print: (line) => { out.push(line); }, printError: (line) => { err.push(line); },
    env: {}, onDeploy: (event) => { events.push(event); }
  };
  return { io, events, out, err };
}

describe("local Studio deployment structured channel", () => {
  it.each([false, true])("emits curated progress and structured result, not print output (json=%s)", async (json) => {
    const c = capture();
    expect(await deployCommand(["--local-docker", "--project", ROOT, ...(json ? ["--json"] : [])], c.io)).toBe(0);
    expect(c.events).toEqual([{ phase: "bundling" }, { phase: "building" }, { phase: "health" }, { url: URL }]);
    expect(JSON.stringify(c.events)).not.toContain(PRIVATE);
    expect(JSON.stringify(c.events)).not.toContain("token-file");
    expect(server.deployLocalDocker).toHaveBeenCalledOnce();
    expect(vi.mocked(server.deployLocalDocker).mock.calls[0]![0]).toMatchObject({ projectPath: ROOT });
    if (json) expect(JSON.parse(c.out.join("\n"))).toEqual(result);
    else expect(c.out.join("\n")).toContain(PRIVATE);
    expect(c.err).toEqual([]);
  });

  it("keeps CLI failure diagnostics private to printError and emits no success result", async () => {
    vi.mocked(server.deployLocalDocker).mockImplementationOnce(async (options) => {
      (options as typeof options & { onPhase?: (phase: string) => void }).onPhase?.("building");
      throw new Error(PRIVATE);
    });
    const c = capture();
    expect(await deployCommand(["--local-docker", "--project", ROOT], c.io)).toBe(1);
    expect(c.events).toEqual([{ phase: "building" }]);
    expect(c.err.join("\n")).toContain(PRIVATE);
    expect(JSON.stringify(c.events)).not.toContain(PRIVATE);
  });
});
