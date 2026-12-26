/** Windows starts `git.exe` and `git` as the same program: the chat asks about both, and a rule for one holds for the other. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { answerToCommand } from "./command-yes.js";
import {
  evaluateManagedToolPolicy,
  setManagedSettingsSystemPathForTests,
  type ManagedToolPolicy,
} from "./managed-settings.js";
import type { ChatOperatorState } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { takeBackYes } from "./take-back-yes.js";
import type { ChatConfirmRequest } from "./types.js";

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

describe("a yes for edits", () => {
  const onWindows = path.sep === "\\";
  let base: string;
  let shop: string;
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "omega edits on windows-"));
    shop = path.join(base, "a shop with a long name");
    for (const file of ["src/a.js", "src/m.js", ".git/config", "id_rsa.pem"]) {
      mkdirSync(path.dirname(path.join(shop, file)), { recursive: true });
      writeFileSync(path.join(shop, file), "x");
    }
    mkdirSync(path.join(base, "other"));
    symlinkSync(path.join(base, "other"), path.join(shop, "way"), "junction");
  });
  afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  /** Why the chat asks about a change after a yes for all edits, or "covered". The yes is given on the card of `src/a.js`. */
  async function afterTheYes(root = shop) {
    const answers = new SessionToolApprovals();
    answers.nextMessage("go on");
    const cards: ChatConfirmRequest[] = [];
    const io = {
      env: {},
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (request: ChatConfirmRequest) => {
        cards.push(request);
        if (request.grants?.includes("session") === true) void request.onApprovalScope?.("session");
        return true;
      },
    };
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    const approve = makeChatApproveTool(
      io,
      true,
      sandbox,
      false,
      () => [],
      undefined,
      true,
      () => "default",
      undefined,
      () => true,
    );
    const ask = async (toolName: string, args: Record<string, string>): Promise<string> => {
      cards.length = 0;
      const request = { id: "r", callId: "c", toolName, arguments: args, reason: "asks" };
      const { approved } = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
      return cards.length === 0
        ? approved
          ? "covered"
          : "refused"
        : (cards[0]!.yes?.always ?? (cards[0]!.yes?.again === undefined ? "asked" : "offered"));
    };
    expect(await ask("file_write", { path: "src/a.js", content: "y" })).toBe("offered");
    // Nothing holds commands here, and in a trusted folder they run without a question.
    expect(cards[0]!.yes!.alsoOf).toBe("what npm test runs");
    return {
      write: (file: string) => ask("file_write", { path: file, content: "y" }),
      move: (from: string, to: string) => ask("file_move", { from, to }),
    };
  }

  it("covers other files of the folder, new ones and renames", async () => {
    const { write, move } = await afterTheYes();
    const more = [
      "SRC\\B.JS",
      `${shop.charAt(0).toLowerCase()}${shop.slice(1)}\\src\\b.js`,
      `${shop.charAt(0).toUpperCase()}${shop.slice(1).toUpperCase()}\\new\\b.js`,
      `${realpathSync.native(shop)}\\src\\b.js`,
      ".\\src\\..\\src\\b.js",
    ];
    for (const file of [
      "src/b.js",
      "src/new/c.js",
      "build.ps1",
      "src/node.js",
      ...(onWindows ? more : []),
    ])
      expect(await write(file), file).toBe("covered");
    expect(await move("src/a.js", "src/z.js")).toBe("covered");
  });

  it("asks each time about names that Windows can take for another file, and about what starts by itself", async () => {
    const { write, move } = await afterTheYes();
    const more = [
      ".GIT\\config",
      "..\\outside.txt",
      "way\\x.js",
      "WAY\\..\\way\\x.js",
      `${base}\\other\\x.js`,
      "C:x.js",
      "\\\\?\\C:\\x.js",
      "src\\a.js.",
      "git.js",
      "NODE.JS",
    ];
    for (const file of [
      "src/a.js.",
      "src/a.js ",
      "src/new./a.js",
      "src/a.js:note",
      "src/nul.txt",
      "CON",
      "src/lpt1.log",
      "new~1/config",
      "//server/share/a.js",
      "build.cmd",
      "src/git.EXE",
      "desktop.ini",
      "docs/more.lnk",
      "docs/more.searchConnector-ms",
      "tools/git.exe.config",
      "Microsoft.PowerShell_profile.ps1",
      ".git/config",
      "AGENTS.md",
      "package/node_modules/x.js",
      "../outside.txt",
      ...(onWindows ? more : []),
    ])
      expect(await write(file), file).not.toMatch(/^(?:covered|offered)$/u);
    expect(await move("id_rsa.pem", "src/note.pem")).toContain("secrets");
    expect(await move("src/a.js", "src/m.js")).not.toMatch(/^(?:covered|offered)$/u);
  }, 30_000);

  it.runIf(onWindows)("a short name is the folder or the file itself", async () => {
    const short = (long: string): string =>
      spawnSync("cmd", ["/d", "/s", "/c", `for %I in ("${long}") do @echo %~sI`], {
        encoding: "utf8",
        windowsVerbatimArguments: true,
      }).stdout.trim();
    const { write } = await afterTheYes(short(shop));
    expect(await write("src/b.js")).toBe("covered");
    expect(await write(path.join(shop, "src", "b.js"))).toBe("covered");
    expect(await write(path.join(short(shop), "src", "b.js"))).toBe("covered");
    const git = await write(path.join(short(path.join(shop, ".git")), "config"));
    expect(git).not.toMatch(/^(?:covered|offered)$/u);
  });
});

describe("a yes for git commands", () => {
  let shop: string;
  beforeEach(() => {
    shop = mkdtempSync(path.join(tmpdir(), "omega-git-on-windows-"));
    spawnSync("git", ["init", "-q", shop]);
  });
  afterEach(() => rmSync(shop, { recursive: true, force: true, maxRetries: 5 }));

  /** The answer to a line as the sandbox read it: `writes` are its git commands that write the repository. */
  function answer(answers: SessionToolApprovals, line: string, writes?: readonly string[]) {
    return answerToCommand({
      root: shop,
      line,
      cwd: undefined,
      ...(writes === undefined ? {} : { writes }),
      callId: "c",
      key: line,
      answers,
      standing: { trustedFolder: true, fenced: false },
      stopped: false,
      factor: "git_changes_repository",
      kept: () => [],
      rate: () => undefined,
    });
  }

  it("covers the ones that lose nothing, and no other line", () => {
    const answers = new SessionToolApprovals();
    const first = answer(answers, "git commit", ["git commit"]);
    expect(first.card.again).toContain("git commands that lose nothing");
    first.keep!();
    expect(
      answer(answers, "git add && git commit", ["git add", "git commit"]).covered,
    ).toBeDefined();
    for (const [line, write] of [
      ["git add && git status", "git add"],
      ["git commit && git log -1", "git commit"],
    ] as const)
      expect(answer(answers, line, [write]).covered, line).toBeDefined();
    for (const [line, writes] of [
      ["cd C: && git add", ["git add"]],
      ["git commit && cat x.js", ["git commit"]],
      ["git push", ["git push"]],
      ["git commit && npm test", ["git commit"]],
      ["npm test", undefined],
      ["git status", undefined],
    ] as const)
      expect(answer(answers, line, writes).covered, line).toBeUndefined();
    const state = {
      approvedCommandPrefixes: [],
      approvedToolCalls: answers,
      permissionMode: "default",
    } as unknown as ChatOperatorState;
    takeBackYes({ workspaceRoot: shop, state }, "git commit", { store: false });
    expect(answer(answers, "git commit", ["git commit"]).covered).toBeUndefined();
  });
});
