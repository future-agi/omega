import { expect, it } from "vitest";
import {
  aggregateProcesses,
  COMMAND_OF_A_STEP,
  type SnapshotShellJob,
} from "../process-registry.js";
import {
  advanceTray,
  brokenToolsOf,
  EMPTY_TRAY,
  trayEntriesFromProcesses,
} from "./background-tray.js";
import { NOTHING_RUNS, runningNow, type RunningNow } from "./bottom-rows.js";
import { runningName } from "./command-words.js";
import { commandRow, type CommandOfProcess } from "./commands-beside.js";
import type { GovernedCommandRow } from "./governed-process-groups.js";

/** What Omega really starts for `npm test` on Linux: a program of its own that watches over it. */
const WATCHER =
  "/usr/bin/python3 -I -S -c import ctypes, os, signal, struct, sys, time - bash -lc npm test";
const row = (more: Partial<GovernedCommandRow> = {}): GovernedCommandRow => ({
  pid: 500,
  pgid: 500,
  ppid: 1,
  command: WATCHER,
  ...more,
});
const npmTest = (more: Partial<CommandOfProcess> = {}): CommandOfProcess => ({
  expectedCommand: "bash -lc npm test",
  ended: false,
  group: 500,
  ...more,
});

/** The words at the bottom after each look at the list, one look a second. */
function atTheBottom(looks: readonly (readonly SnapshotShellJob[])[]): readonly string[] {
  let tray = EMPTY_TRAY;
  return looks.map((shellJobs, index) => {
    const now = 1_000_000 + index * 1_000;
    tray = advanceTray(tray, trayEntriesFromProcesses(aggregateProcesses({ shellJobs }), now), now);
    const { works, ended }: RunningNow = runningNow({
      tray,
      onBoard: () => false,
      helpers: 0,
      teams: [],
      cardsHidden: 0,
      cardShown: false,
      scheduled: 0,
      broken: [],
    });
    return [
      ...works.map(({ label }) => label),
      ...(ended ? [`${ended.label} ${ended.words}`] : []),
    ].join(", ");
  });
}
const job = (one: GovernedCommandRow, command: CommandOfProcess | undefined): SnapshotShellJob => ({
  id: `pid-${one.pid}`,
  ...commandRow(one, command),
});

it("a command of a step stands nowhere at the bottom: while it runs, in the moment it ends, and behind it", () => {
  expect(commandRow(row(), npmTest())).toEqual({ command: "npm test", detail: COMMAND_OF_A_STEP });
  // The table was read just before it ended, or its watcher is still at the door.
  expect(commandRow(row(), npmTest({ ended: true }))).toEqual({
    command: "npm test",
    detail: COMMAND_OF_A_STEP,
  });
  expect(
    atTheBottom([[job(row(), npmTest())], [job(row(), npmTest({ ended: true }))], [], []]),
  ).toEqual(["", "", "", ""]);
  // A program can give itself another name in the table: `npm`.
  expect(atTheBottom([[job(row({ command: "npm" }), npmTest({ ended: true }))], []])).toEqual([
    "",
    "",
  ]);
});

it("what goes on behind a command stands there by the words of the command, and by its own when it left the group", () => {
  const start = npmTest({ expectedCommand: "bash -lc npm start &", ended: true });
  const left = row({ command: WATCHER, leaderIsGone: true });
  expect(atTheBottom([[job(left, start)], [job(left, start)], []])).toEqual([
    "npm start",
    "npm start",
    "npm start ended after 2s",
  ]);
  const own = row({ pid: 700, pgid: 700, command: "node server.js" });
  expect(commandRow(own, start)).toEqual({ command: "node server.js" });
  // While its command is still under way, the step names that.
  expect(commandRow(own, { ...start, ended: false }).detail).toBe(COMMAND_OF_A_STEP);
});

it("hides a secret in the words, and leaves out what is set in front", () => {
  const { command } = commandRow(
    row({ leaderIsGone: true }),
    npmTest({
      expectedCommand: "bash -lc API_KEY=sk-proj-madeupmadeupmadeup1234567890 npm start",
      ended: true,
    }),
  );
  expect(command).not.toContain("madeup");
  expect(runningName(command)).toBe("npm start");
});

it.each([
  ["npm start", "npm start"],
  ["env A='two words' B=2 npm start --port=3", "npm start --port=3"],
  ["A=1", "A=1"],
  ["python3 -m http.server 4973", "python3 -m http.server 4973"],
  ["cd shop && npm start", "npm start"],
  [
    'set -euo pipefail\nlog=$(mktemp)\nexport PORT=3000\nmkdir -p out\nnpm start > "$log" 2>&1',
    "npm start",
  ],
  ["# the server isn't up yet\ncd /srv/shop\nnode server.js", "node server.js"],
  ["set -e; A=1 B=2 npm run dev -- --host", "npm run dev -- --host"],
  ["echo starting; sleep 2; npm start", "npm start"],
  ["(cd shop && npm start)", "npm start"],
  ["while true; do npm start; sleep 1; done", "npm start"],
  ["for f in a b; do node $f.js; done", "node $f.js"],
  ["if [ -f a ]; then make; fi", "make"],
  ["npm start | tee log.txt", "npm start"],
  ["nohup npm start > log 2>&1 &", "npm start"],
  ['cd a\npython3 -m http.server 4975 > "$log" 2>&1', "python3 -m http.server 4975"],
  ["cd a; node -e 'if (2 > 1) run()' 2>/dev/null", "node -e if (2 > 1) run()"],
  ["bash -lc 'set -e; cd shop; npm start'", "npm start"],
  ["sleep 60", "sleep 60"],
  ["cd shop", "cd shop"],
  ["cat > a.py <<PY\nprint(1)\nPY\npython3 a.py", "python3 a.py"],
  ["cat > a.py <<PY\nprint(1)\nPY", "a command that writes a.py"],
  ["echo 'an open quote", "echo 'an open quote"],
])("names a command by its first part that does something: %j", (command, name) => {
  expect(runningName(command)).toBe(name);
});

it.each([
  ["killed", undefined, "npm start stopped after 1s"],
  ["exited", 0, "npm start ended after 1s"],
  ["exited", 1, "npm start failed after 1s"],
  ["failed", undefined, "npm start failed after 1s"],
])("a command beside the chat ends in its own word: %s %s", (state, exitCode, words) => {
  const start: SnapshotShellJob = {
    id: "job_1",
    command: "npm start",
    detail: "shell tool · chat session",
  };
  const end = { ...start, state, ...(exitCode === undefined ? {} : { exitCode }) };
  expect(atTheBottom([[{ ...start, state: "running" }], [end], [end]])).toEqual([
    "npm start",
    words,
    words,
  ]);
  // One that nobody saw running says nothing, however long the list keeps it.
  expect(atTheBottom([[end], [end]])).toEqual(["", ""]);
});

it("a connector that the person turned off is not one that does not answer", () => {
  const mcp = (status: string) =>
    brokenToolsOf(aggregateProcesses({ mcpServers: [{ name: "my_mail", status }] }));
  expect(mcp("off")).toEqual([]);
  expect(mcp("unavailable")).toEqual(["my_mail"]);
  expect(mcp("imported")).toEqual([]);
  expect(NOTHING_RUNS.broken).toEqual([]);
});
