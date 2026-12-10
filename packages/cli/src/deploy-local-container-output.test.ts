// The container output omega deploy --local-docker prints after a failed revision ("Container output:"): the deployer hands it
// over already masked (maskRevisionOutput), and the CLI's own output sink masks every --secret value it read again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  deployLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => undefined)
}));
const server = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");

// Synthetic values only.
const PLANTED = "planted-secret-0123456789abcdefg";
async function failedDeploy(logs: string, secret: string) {
  vi.mocked(server.deployLocalDocker).mockRejectedValueOnce(new server.LocalDeployError("Revision 1 of demo did not become healthy: timeout", logs));
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["--local-docker", "--project", "/project", "--secret", "API_KEY"],
    { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: { API_KEY: secret } });
  return { code, out, err, text: [...out, ...err].join("\n") };
}

beforeEach(() => {
  vi.mocked(server.deployLocalDocker).mockReset();
  vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
    root: "/project", name: "demo", manifestPath: "/project/omega.agent.json", source: "init",
    entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
    build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
  } as unknown as ReturnType<typeof server.checkDeployProject>);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("omega deploy --local-docker prints a failed revision's container output without a secret value", () => {
  it("DEPLOY-LOCAL-CONTAINER-OUTPUT-MASKED a --secret value in the deployer's container output is not printed", async () => {
    const result = await failedDeploy(`booting with ${PLANTED} set\nError: boom\n`, PLANTED);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("Container output:\nbooting with [redacted] set\nError: boom");
    expect(result.text).not.toContain(PLANTED);
  });

  it("DEPLOY-LOCAL-CONTAINER-OUTPUT-MASKED-SHORT a 6-character --secret value in the deployer's container output is not printed", async () => {
    const result = await failedDeploy("Error: key s3cr6t refused\n", "s3cr6t");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("Container output:\nError: key [redacted] refused");
    expect(result.text).not.toContain("s3cr6t");
  });
});
