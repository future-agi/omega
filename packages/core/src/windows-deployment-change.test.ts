import { afterEach, describe, expect, it } from "vitest";
import { classifyOmegaCommandRisk } from "./worker-command-approval.js";

const realPlatform = process.platform;
const on = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: platform });
afterEach(() => on(realPlatform));

const DEPLOYS = [
  "omega.cmd deploy",
  "OMEGA.CMD deploy --yes",
  "omega.exe deploy",
  "omega.ps1 deploy",
  '"C:\\Users\\me\\AppData\\Roaming\\npm\\omega.cmd" deploy',
  "C:\\npm\\omega.cmd deploy --yes",
  "node packages\\cli\\dist deploy",
  'node "packages\\cli\\dist" deploy',
  "node.exe packages\\cli\\dist\\index.js deploy",
  "node packages\\cli/dist deploy",
  "npx.cmd omega deploy",
  "echo ok && omega.cmd deploy",
];
const NOT_DEPLOYS = [
  "omega.cmd deploy status",
  "omega.cmd --version",
  "echo omega.cmd",
  "node.exe src\\server.js",
  "copy dist\\a deploy",
];

describe("a deployment named the Windows way", () => {
  it.each(DEPLOYS)("%s is a deployment on Windows", (command) => {
    on("win32");
    expect(classifyOmegaCommandRisk(command)).toMatchObject({
      level: "high",
      factors: expect.arrayContaining(["deployment_change"]),
    });
  });

  it.each(NOT_DEPLOYS)("%s is not", (command) => {
    on("win32");
    expect(classifyOmegaCommandRisk(command).factors).not.toContain("deployment_change");
  });

  it("reads the same lines as before on Linux", () => {
    on("linux");
    for (const command of ["omega.cmd deploy", "node packages\\cli\\dist deploy"])
      expect(classifyOmegaCommandRisk(command).level).toBe("low");
    expect(classifyOmegaCommandRisk("node packages/cli/dist deploy").level).toBe("high");
  });
});
