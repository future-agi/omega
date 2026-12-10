// The customize page's smallest example and "What the model sees": the piped session prints one receipt
// per command, the settings are in force, and the next message reaches the model with them in front.
// Also: line-mode settings last for the process, the renderer commands are guidance only, OMEGA_HOME
// moves the per-user files, and /terminal-setup only reports.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLI, at, keylessEnv, makeWorkspace, pipeChat } from "./chat-driver.ts";
import { main as modelView } from "./customize-model-view.ts";
import { QUESTION, SESSION, describe, main } from "./customize.ts";

test("piped: one receipt per command, nothing sent to a model", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], readFileSync(SESSION, "utf8"));
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.records.map((record) => Object.keys(record)[0]), [
      "theme",
      "statusline",
      "personality",
      "output-style",
      "goal",
      "side"
    ]);
    assert.ok(run.records.every((record) => !("turn" in record)), "no model turn");
  } finally {
    ws.cleanup();
  }
});

test("the summary the page shows", async () => {
  assert.deepEqual(describe(await main()), [
    "/theme        theme plain, rich rendering false",
    "/statusline   statusline false",
    "/personality  personality concise",
    "/output-style output style bullet",
    '/goal         goal "ship the 2.4 release notes"',
    '/side         side notes ["cite a file path for every claim"]',
    "/config       theme plain, statusline false, personality concise, output style bullet"
  ]);
});

test("what the model sees: the operator block, then the question", async () => {
  assert.deepEqual(await modelView(), [
    "<operator-control-plane>",
    "Personality: concise.",
    "Output style: bullet.",
    "Active goal: ship the 2.4 release notes",
    "Side-channel notes:",
    "- cite a file path for every claim",
    "</operator-control-plane>",
    "",
    QUESTION
  ]);
});

test("line-mode settings last for the process: a resumed session starts from the defaults", () => {
  const ws = makeWorkspace();
  try {
    pipeChat(ws, ["--backend", "echo"], "/goal ship it\n/theme plain\nhello\n");
    const resumed = pipeChat(ws, ["--backend", "echo", "--continue"], "/goal\n/theme\n");
    const [, goal, theme] = resumed.records;
    assert.equal(at(goal, "goal.goal"), "none");
    assert.equal(at(theme, "theme.theme"), "auto");
  } finally {
    ws.cleanup();
  }
});

test("/color, /focus, /scroll-speed, /tui and /profile change nothing; typed, each prints one line", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/color blue\n/focus\n/scroll-speed\n/tui fullscreen\n/profile work\n");
    assert.deepEqual(run.records.map((record) => at(record, "externalPlatform.status")), Array(5).fill("guidance-only"));
    assert.deepEqual(run.records.map((record) => at(record, "externalPlatform.boundary.writes")), Array(5).fill(false));
    // Without --json each prints the one line the page quotes for /tui.
    const human = spawnSync(process.execPath, [CLI, "chat", "--backend", "echo", "--no-tui"], {
      cwd: ws.project,
      env: keylessEnv(ws),
      input: "/tui fullscreen\n/color blue\n",
      encoding: "utf8",
      timeout: 60_000
    });
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^ {2}\/tui → the full-screen layout is a launch flag: omega chat --fullscreen$/m);
    assert.match(human.stdout, /^ {2}\/color → \/theme sets the colours$/m);
  } finally {
    ws.cleanup();
  }
});

test("/statusline off: the status line after each reply goes away", () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, "tmp"), { recursive: true });
    const run = spawnSync(process.execPath, [CLI, "chat", "--backend", "echo", "--no-tui"], {
      cwd: ws.project,
      env: keylessEnv(ws),
      input: "hello\n/statusline off\nagain\n",
      encoding: "utf8",
      timeout: 60_000
    });
    const lines = run.stdout.split("\n").map((line) => line.trim());
    const after = (text: string) => lines[lines.indexOf(text) + 1] ?? "";
    assert.match(after("Echo: hello"), /^status: turn=1 /);
    assert.doesNotMatch(after("Echo: again"), /^status:/);
  } finally {
    ws.cleanup();
  }
});

test("OMEGA_HOME moves the files: config.json is read there and notify-settings.json written there", () => {
  const ws = makeWorkspace();
  try {
    const omegaHome = join(ws.root, "omega-home");
    mkdirSync(omegaHome);
    writeFileSync(join(omegaHome, "config.json"), JSON.stringify({ chat: { terminalPreferences: { statusline: false } } }));
    const run = pipeChat(ws, ["--backend", "echo"], "/config\n/notifications off turn-complete\n", { OMEGA_HOME: omegaHome });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(at(run.records[0], "config.effective.operator.statusline"), false);
    assert.ok(existsSync(join(omegaHome, "notify-settings.json")));
    assert.ok(!existsSync(join(ws.home, ".omega", "notify-settings.json")));
  } finally {
    ws.cleanup();
  }
});

test("/terminal-setup reports the terminal and changes nothing", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/terminal-setup\n");
    assert.equal(run.status, 0, run.stderr);
    const [setup] = run.records;
    assert.equal(at(setup, "terminalSetup.terminal.isTty"), false);
    assert.equal(at(setup, "terminalSetup.rendering.statusline"), true);
    assert.equal(at(setup, "terminalSetup.input.keymap"), "default");
    assert.equal(at(setup, "terminalSetup.safety.writes"), false);
  } finally {
    ws.cleanup();
  }
});
