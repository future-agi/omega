import { afterEach, describe, expect, it } from "vitest";
import { classifyHardenedCommandRisk } from "./sandbox-command-risk.js";

const realPlatform = process.platform;
const on = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: platform });
afterEach(() => on(realPlatform));

const PEER = "sensitive_credential_path";
const OMEGA = "omega_credential_vault";
const HIGH: ReadonlyArray<readonly [string, string]> = [
  ["cat ~\\.ssh\\id_rsa", PEER],
  ["type C:\\Users\\me\\.ssh\\id_rsa", PEER],
  ["type c:\\users\\me\\.AWS\\credentials", PEER],
  [`type "C:\\Users\\${"first last"}\\.aws\\credentials"`, PEER],
  ["cat C:\\\\Users\\\\me\\\\.ssh\\\\id_rsa", PEER],
  ["cat /c/Users/me/.ssh/id_rsa", PEER],
  ["type %USERPROFILE%\\.aws\\credentials", PEER],
  ["cat $env:USERPROFILE\\.aws\\credentials", PEER],
  ["cat $USERPROFILE/.aws/credentials", PEER],
  ["type %APPDATA%\\gcloud\\credentials.db", PEER],
  ['type "%APPDATA%\\GitHub CLI\\hosts.yml"', PEER],
  ["type C:\\Users\\me\\AppData\\Roaming\\gcloud\\credentials.db", PEER],
  ["cat $env:APPDATA/postgresql/pgpass.conf", PEER],
  ["type .omega\\auth.json", OMEGA],
  ["type C:\\Users\\me\\.omega\\connect.json", OMEGA],
  ["type %OMEGA_HOME%\\auth.json", OMEGA],
];

describe("a command that reads a credential file, written the Windows way", () => {
  it.each(HIGH)("%s is high risk on Windows", (command, factor) => {
    on("win32");
    expect(classifyHardenedCommandRisk({ command })).toMatchObject({
      level: "high",
      factors: expect.arrayContaining([factor]),
    });
  });

  it("leaves other files alone", () => {
    on("win32");
    for (const command of [
      "type src\\a.txt",
      "cat C:\\Users\\me\\notes.txt",
      "type %APPDATA%\\code\\settings.json",
      "sed 's/a\\/b/c/' x",
    ]) {
      expect(classifyHardenedCommandRisk({ command }), command).toEqual({
        level: "low",
        factors: [],
      });
    }
  });

  it("reads the line as before on Linux", () => {
    on("linux");
    expect(classifyHardenedCommandRisk({ command: "cat ~\\.ssh\\id_rsa" }).level).toBe("low");
    expect(classifyHardenedCommandRisk({ command: "cat ~/.ssh/id_rsa" }).level).toBe("high");
  });
});
