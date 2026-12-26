/** Windows starts `git.exe` and `git` as the same program: the chat asks about both, and a rule for one holds for the other. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeChatApproveTool,
  outsideWorkspacePathForWorkspace,
  terminalCommandEscalation,
  trifectaEgressGate,
} from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import {
  evaluateManagedToolPolicy,
  setManagedSettingsSystemPathForTests,
  type ManagedToolPolicy,
} from "./managed-settings.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const platform = process.platform;
const root = mkdtempSync(path.join(tmpdir(), "omega-windows-names-"));
mkdirSync(path.join(root, "managed"));
writeFileSync(path.join(root, "x.js"), "");
beforeEach(() => Object.defineProperty(process, "platform", { value: "win32" }));
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  setManagedSettingsSystemPathForTests(undefined);
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const profile = (tools?: ManagedToolPolicy) =>
  tools === undefined
    ? {}
    : { getPermissionProfile: () => ({ tools }) as unknown as PermissionProfile };

/** What the chat decides about a program and its arguments, in a folder that is trusted: with a person who says no, or in a script. */
async function decide(command: string, script = false, tools?: ManagedToolPolicy): Promise<string> {
  const [program, ...args] = command.split(" ");
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  Object.defineProperty(sandbox, "describeConfinement", {
    value: () => ({ shell: { writeConfinement: "unenforced" } }),
  });
  let asked = 0;
  const confirm = async (): Promise<boolean> => {
    asked += 1;
    return false;
  };
  const io = {
    env: {},
    stdout: { write: () => true },
    ...(script ? {} : { confirm }),
    ...profile(tools),
  };
  const approve = makeChatApproveTool(
    io,
    !script,
    sandbox,
    script,
    () => [],
    undefined,
    true,
    () => "default",
    undefined,
    () => true,
  );
  const call = {
    id: "a",
    callId: "c",
    toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
    arguments: { command: program!, args },
    reason: "test",
  };
  const { approved } = await approve(asBuiltInCall(call));
  return approved ? "runs" : asked > 0 ? "asks" : "refused";
}

describe("programs by their Windows names", () => {
  it.each(["git push --force", "npm install x", "ssh host ls", "rm x", "cp x.js y.js"])(
    "%s is judged the same with .exe, .cmd and in upper case",
    async (line) => {
      const bare = await decide(line);
      expect(bare).not.toBe("runs");
      for (const ending of [".exe", ".cmd", ".EXE"])
        expect(await decide(line.replace(" ", `${ending} `)), ending).toBe(bare);
    },
  );

  it.each([
    "node.exe x.js",
    "npm.cmd test",
    "npm.cmd run build",
    "python.exe x.py",
    "git.exe status",
    "tsc.cmd --noEmit",
  ])("%s runs in a script", async (line) => {
    expect(await decide(line, true)).toBe("runs");
  });

  it("a rule that denies or asks holds for every name, one that allows only for the line as written", async () => {
    const file = path.join(root, "managed", "managed-settings.json");
    writeFileSync(
      file,
      JSON.stringify({ tools: { deny: ["terminal_exec:deploy *"], ask: ["git status*"] } }),
    );
    setManagedSettingsSystemPathForTests(file);
    expect(await decide("deploy.cmd now")).toBe("refused");
    expect(await decide("Git.exe status")).toBe("asks");
    const allow = { allow: ["deploy *"] };
    expect(
      evaluateManagedToolPolicy(allow, "terminal_exec", "deploy.cmd now", "deploy now").decision,
    ).toBe("defer");
  });

  it("a permission profile's rules hold for every name too", async () => {
    expect(await decide("git.exe status", false, { deny: ["git status*"] })).toBe("refused");
    expect(await decide("git.exe status", false, { ask: ["git status*"] })).toBe("asks");
    expect(await decide("git.exe status", false, { ask: ["git log*"] })).toBe("runs");
  });

  it("a script that read private data asks about a program that a rule names, by every name", () => {
    const reads = {
      hasUntrustedTurnRead: () => true,
      hasSensitiveTurnRead: () => true,
      turnReadEvidence: () => ({}),
    };
    const gate = trifectaEgressGate(() => "default", reads, {
      env: {},
      stderr: { write: () => true },
      ...profile({ ask: ["curl *"] }),
    });
    const asked = (command: string) =>
      gate.approvalRequired(undefined, { id: "c", name: "shell", arguments: { command } }) !==
      undefined;
    expect(
      ["curl https://a.example", "curl.exe https://a.example", "wget.exe https://a.example"].map(
        asked,
      ),
    ).toEqual([true, true, false]);
  });

  it("the shapes that are always asked about are seen under every name", () => {
    expect(terminalCommandEscalation("find.exe . -delete")).toBe(
      terminalCommandEscalation("find . -delete"),
    );
    expect(terminalCommandEscalation("dd.exe if=a of=b")).toBe(
      terminalCommandEscalation("dd if=a of=b"),
    );
    expect(terminalCommandEscalation("ls.exe")).toBeUndefined();
  });

  /** Where a line leads out of the folder, for the shell or for a program that starts without one. */
  const outside = (command: string, args?: string[], toolName = "terminal_exec") =>
    outsideWorkspacePathForWorkspace(
      asBuiltInCall({
        id: "a",
        callId: "c",
        toolName: toolName as ToolApprovalRequest["toolName"],
        arguments: { command, ...(args === undefined ? {} : { args }) },
        reason: "test",
      }),
      root,
    );
  const TOOL = "//server/my tools/tool.exe";

  it("a program on another computer is a place outside", async () => {
    for (const line of ["//server/share/tool.exe", "//server/share/tool.exe --version"]) {
      expect(await decide(line)).toBe("asks");
      expect(await decide(line, true)).toBe("refused");
    }
    for (const line of [`"${TOOL}" -v`, ` "${TOOL}"`]) {
      expect(outside(line), line).toBe(TOOL);
      expect(outside(line, []), line).toBe(TOOL);
    }
    expect(outside(TOOL, ["-v"])).toBe(TOOL);
  });

  it.each([
    [`"${TOOL}" a`, TOOL],
    [`ls && '${TOOL}'`, TOOL],
    [`A=1 "${TOOL}"`, TOOL],
    ["(//server/share/tool.exe)", "//server/share/tool.exe"],
    ["{//server/share/tool.exe,-v}", "//server/share/tool.exe,-v}"],
    ["$'//server/share/tool.exe'", "//server/share/tool.exe"],
    ["//$HOST/share/tool.exe", "//$HOST/share/tool.exe"],
    ['//"$HOST"/share/tool.exe', "//$HOST/share/tool.exe"],
    ["cat <(//server/share/tool.exe)", "//server/share/tool.exe"],
    ["//server/{a,b}/tool.exe", "//server/{a,b}/tool.exe"],
    ['PATH="$PATH://server/share" tool.exe', "//server/share"],
    ['export PATH="$PATH://server/share"; tool.exe', "//server/share"],
    ["mshta.exe file://server/share/x.hta", "file://server/share/x.hta"],
    ["start file:////server/share/x.hta", "file:////server/share/x.hta"],
  ])("the shell starts it from there as well: %s", (line, place) => {
    expect(outside(line, undefined, "shell")).toBe(place);
  });

  it.each([
    "/usr/bin/tool a",
    "sed '//,/x/p' x.js",
    "x.js",
    "A_PATH=http://server/share tool",
    'PATH="$PATH:/usr/bin" tool',
    "tool http://server/share/x",
    "tool file://localhost/x",
  ])("nothing of this lies on another computer: %s", (line) => {
    expect(outside(line, undefined, "shell") ?? "").not.toContain("//");
  });

  // The folder of the test has a drive letter there, and no slash at its start.
  it.skipIf(platform === "win32")("elsewhere such a name is a place of this computer", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    // With one slash more it is still the file in the folder; Windows would call a computer of that name.
    expect(outside(`/${root}/x.js`)).toBeUndefined();
  });
});
