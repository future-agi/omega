import { describe, expect, it } from "vitest";
import {
  collectProcessDescendants,
  killGovernedShellTree,
  killOwnGroupChildrenNow,
  parseWindowsProcessTable,
  readProcessTable,
  readProcessTableAsync,
  selectGovernedShellChildren,
  WINDOWS_PROCESS_TABLE_SCRIPT,
  type KillTreeIo,
  type PsProcessRow,
} from "./kill-tree.js";

const ROOT = 100;
const GIT_BASH = '"C:\\Program Files\\Git\\bin\\bash.exe"';
/** What Node starts for `npm`, a .cmd file: cmd.exe with every word in quotes. */
const NPM =
  'C:\\Windows\\System32\\cmd.exe /d /e:on /v:off /s /c ""C:\\Program Files\\nodejs\\npm.CMD"';

const row = (pid: number, ppid: number, startedAt: number, command: string): PsProcessRow => ({
  pid,
  pgid: pid,
  ppid,
  startedAt,
  command,
});

const TABLE: readonly PsProcessRow[] = [
  row(ROOT, 4, 1_000, "node omega chat"),
  row(201, ROOT, 2_000, `${GIT_BASH} -lc "pnpm test --filter core && echo \\"all done\\""`),
  row(202, 201, 2_100, "C:\\Program Files\\Git\\usr\\bin\\bash.exe -lc x"),
  row(203, 202, 2_200, "node vitest-worker"),
  row(301, ROOT, 1_500, `${NPM} "exec" "mcp-server-notion""`),
  row(401, ROOT, 2_050, `${GIT_BASH} -lc "python lane-script.py"`),
  row(999, 4, 500, "unrelated.exe"),
];
const TURN = 'pnpm test --filter core && echo "all done"';

/** The processes of a fake Windows: what is asked to end, and what is left. */
function windows(
  rows: readonly PsProcessRow[],
  opts: {
    /** Pids that `taskkill` does not end. */
    readonly taskkillMisses?: readonly number[];
    /** Pids that nobody may end. */
    readonly denied?: readonly number[];
    /** What the second look at the table shows. */
    readonly later?: () => readonly PsProcessRow[];
  } = {},
) {
  const live = new Set(rows.map(({ pid }) => pid));
  const taskkilled: number[] = [];
  const ended: number[] = [];
  let looksAgain = 0;
  const io: KillTreeIo = {
    platform: "win32",
    graceMs: 100,
    sleep: async () => undefined,
    listProcessTable: () => rows,
    listProcessTableAgain: async () => {
      looksAgain += 1;
      return opts.later?.() ?? rows.filter(({ pid }) => live.has(pid));
    },
    endWindowsTree: async (pid) => {
      taskkilled.push(pid);
      for (const one of [pid, ...collectProcessDescendants(rows, [pid])])
        if (opts.taskkillMisses?.includes(one) !== true) live.delete(one);
    },
    kill: (pid, signal) => {
      if (!live.has(pid)) throw new Error("ESRCH");
      if (signal === 0) return;
      ended.push(pid);
      if (opts.denied?.includes(pid) === true) throw new Error("EPERM");
      live.delete(pid);
    },
  };
  return { io, live, taskkilled, ended, looksAgain: () => looksAgain };
}

const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

describe("parseWindowsProcessTable", () => {
  it("reads pid, parent, start and command line, each process as its own group", () => {
    const text = [
      `0 0  ${base64("")}`,
      `201 100 20261229120000.250000+330 ${base64("bash -lc ls")}`,
      `202 201 20261229063000.500000+000 ${base64("node ü.js")}`,
      "",
    ].join("\r\n");
    expect(parseWindowsProcessTable(text)).toEqual([
      { pid: 0, pgid: 0, ppid: 0, command: "" },
      {
        pid: 201,
        pgid: 201,
        ppid: 100,
        command: "bash -lc ls",
        startedAt: Date.UTC(2026, 11, 29, 6, 30, 0, 250),
      },
      {
        pid: 202,
        pgid: 202,
        ppid: 201,
        command: "node ü.js",
        startedAt: Date.UTC(2026, 11, 29, 6, 30, 0, 500),
      },
    ]);
  });

  it("does not let a command line of several lines pass for another process", () => {
    const forged = `bash -lc "echo\n999 100 20261229120000.000000+000 ${base64("x")}\n"`;
    const rows = parseWindowsProcessTable(`201 100 20261229120000.000000+000 ${base64(forged)}\n`);
    expect(rows.map(({ pid }) => pid)).toEqual([201]);
    expect(rows[0]?.command).toBe(forged);
  });

  it("skips lines it cannot read and the console host that Windows adds", () => {
    const rows = parseWindowsProcessTable(
      [
        "Access is denied.",
        "12 x 20261229120000.000000+000 eA==",
        `7 201 20261229120000.000000+000 ${base64("\\??\\C:\\Windows\\system32\\conhost.exe 0x4")}`,
        `8 201 20261229120000.000000+000 ${base64("node conhost.exe.js")}`,
      ].join("\n"),
    );
    expect(rows.map(({ pid }) => pid)).toEqual([8]);
  });
});

describe("reading the table on Windows", () => {
  const answer = `201 100 20261229120000.000000+000 ${base64("bash -lc ls")}\r\n`;

  it("asks the PowerShell of Windows by its full path, at once and in the background", async () => {
    const asked: { file: string; args: readonly string[]; timeout: number }[] = [];
    const reader = (file: string, args: readonly string[], timeout: number): string => {
      asked.push({ file, args, timeout });
      return answer;
    };
    const now = readProcessTable("win32", {
      systemDirectory: "C:\\Windows\\System32",
      read: reader,
    });
    const later = await readProcessTableAsync("win32", {
      systemDirectory: "C:\\Windows\\System32",
      readAsync: async (...asks) => reader(...asks),
    });
    expect(now.map(({ pid }) => pid)).toEqual([201]);
    expect(later).toEqual(now);
    for (const { file, args, timeout } of asked) {
      expect(file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(args).toEqual([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_PROCESS_TABLE_SCRIPT,
      ]);
      expect(timeout).toBeGreaterThan(0);
    }
    // An Esc waits for the first of them.
    expect(asked[0]?.timeout).toBeLessThanOrEqual(2_000);
  });

  it("is empty when PowerShell fails, takes too long or is not there", async () => {
    const fails = (): never => {
      throw new Error("ETIMEDOUT");
    };
    const at = { systemDirectory: "C:\\Windows\\System32" };
    expect(readProcessTable("win32", { ...at, read: fails })).toEqual([]);
    expect(await readProcessTableAsync("win32", { ...at, readAsync: async () => fails() })).toEqual(
      [],
    );
    expect(readProcessTable("win32", { systemDirectory: undefined, read: () => answer })).toEqual(
      [],
    );
  });

  it("has a script without a cmdlet or a double quote, which would be slow or need escaping", () => {
    expect(WINDOWS_PROCESS_TABLE_SCRIPT).not.toMatch(
      /"|\b(?:Get|Select|ConvertTo|Write|ForEach)-\w/u,
    );
    expect(WINDOWS_PROCESS_TABLE_SCRIPT).toContain("$PSModuleAutoLoadingPreference = 'None'");
  });
});

describe("choosing the turn's commands on Windows", () => {
  const chosen = (hint: string, rows = TABLE): number[] =>
    selectGovernedShellChildren(rows, {
      rootPid: ROOT,
      commandHints: [hint],
      platform: "win32",
    }).map(({ pid }) => pid);

  it("finds a shell line behind the quotes that Windows needs, and no lane's or server's", () => {
    expect(chosen(TURN)).toEqual([201]);
    expect(chosen("python lane-script.py")).toEqual([401]);
  });

  it("finds a short line and a program that is a .cmd file, but not a part of another line", () => {
    const rows = [
      row(ROOT, 4, 1_000, "node omega chat"),
      row(501, ROOT, 2_000, `${GIT_BASH} -lc ls`),
      row(502, ROOT, 2_000, `${NPM} "test""`),
      row(503, ROOT, 2_000, "C:\\tools\\rg.exe ls"),
      row(504, ROOT, 2_000, `${NPM} "run" "100%%cd:~,%""`),
    ];
    expect(chosen("ls", rows)).toEqual([501]);
    expect(chosen("npm test", rows)).toEqual([502]);
    expect(chosen("rg ls", rows)).toEqual([503]);
    expect(chosen("npm run 100%", rows)).toEqual([504]);
    expect(chosen("test", rows)).toEqual([]);
  });

  it("takes no process that began before the parent whose number it has", () => {
    // Windows keeps the number of a parent that is gone, and gives that number to a new process.
    const old = row(601, ROOT, 900, `${GIT_BASH} -lc "${"pnpm dev server"}"`);
    expect(chosen("pnpm dev server", [...TABLE, old])).toEqual([]);
    const under = row(602, 201, 1_900, "somebody-else.exe");
    expect(collectProcessDescendants([...TABLE, under], [201])).toEqual([202, 203]);
  });
});

describe("killGovernedShellTree on Windows", () => {
  it("ends the whole tree of the turn's command, and says how many it was", async () => {
    const host = windows(TABLE);
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: [TURN],
      io: host.io,
    });
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 3, escalatedGroups: 0 });
    expect(host.taskkilled).toEqual([201]);
    expect([...host.live].sort((a, b) => a - b)).toEqual([ROOT, 301, 401, 999]);
    // All are gone, so nobody looks at the table again.
    expect(host.looksAgain()).toBe(0);
  });

  it("has asked for the end when it returns, because the abort that follows ends the shell", () => {
    const host = windows(TABLE);
    void killGovernedShellTree({ rootPid: ROOT, commandHints: [TURN], io: host.io });
    expect(host.taskkilled).toEqual([201]);
  });

  it("ends one by one what taskkill left", async () => {
    const host = windows(TABLE, { taskkillMisses: [203] });
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: [TURN],
      io: host.io,
    });
    expect(host.ended).toEqual([203]);
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 3, escalatedGroups: 1 });
  });

  it("does not end another program that got the number of one that is gone", async () => {
    const host = windows(TABLE, {
      taskkillMisses: [203],
      later: () => [row(203, 4, 9_000, "somebody-else.exe")],
    });
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: [TURN],
      io: host.io,
    });
    expect(host.ended).toEqual([]);
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 3, escalatedGroups: 0 });
  });

  it("ends nothing by number when the table cannot be read again, and does not count it as ended", async () => {
    const host = windows(TABLE, { taskkillMisses: [203], later: () => [] });
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: [TURN],
      io: host.io,
    });
    expect(host.ended).toEqual([]);
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 2, escalatedGroups: 0 });
  });

  it("does not count a process that Windows would not end", async () => {
    const host = windows(TABLE, { taskkillMisses: [203], denied: [203] });
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: [TURN],
      io: host.io,
    });
    expect(host.ended).toEqual([203]);
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 2, escalatedGroups: 1 });
  });

  it("ends nothing without a match or without a table: the abort still ends the command", async () => {
    const host = windows(TABLE);
    const none = { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
    expect(
      await killGovernedShellTree({ rootPid: ROOT, commandHints: ["other line"], io: host.io }),
    ).toEqual(none);
    const blind = { ...host.io, listProcessTable: () => [] };
    expect(await killGovernedShellTree({ rootPid: ROOT, commandHints: [TURN], io: blind })).toEqual(
      none,
    );
    expect(host.taskkilled).toEqual([]);
  });
});

describe("killOwnGroupChildrenNow on Windows", () => {
  it("reads no table and ends nothing: Windows does not tell a server from an update that goes on", () => {
    const killed: number[] = [];
    let looks = 0;
    killOwnGroupChildrenNow(ROOT, {
      platform: "win32",
      kill: (pid) => void killed.push(pid),
      listProcessTable: () => {
        looks += 1;
        return TABLE;
      },
    });
    expect({ killed, looks }).toEqual({ killed: [], looks: 0 });
  });
});

describe.runIf(process.platform === "win32")("on a real Windows", () => {
  it("finds this process, and ends a shell line with what it started", async () => {
    const { spawn } = await import("node:child_process");
    const rows = await readProcessTableAsync();
    expect(rows.some(({ pid }) => pid === process.pid)).toBe(true);
    const line = `${process.execPath} -e setTimeout(()=>{},60000)`;
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
    const over = new Promise((resolve) => child.once("exit", resolve));
    const result = await killGovernedShellTree({ rootPid: process.pid, commandHints: [line] });
    expect(result.killedProcesses).toBeGreaterThanOrEqual(1);
    await over;
  }, 30_000);
});
