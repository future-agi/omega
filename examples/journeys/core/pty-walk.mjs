#!/usr/bin/env node
// Drive the full-screen `omega chat` under a real pseudo-terminal for the core journey walk.
// Usage: node pty-walk.mjs <accept|reduced> <project-dir> <transcript-out>
// The trust card opens on "run reduced": Enter runs reduced, and ↑ then Enter trusts the folder.
// It answers the trust card, asks about notes.txt, waits for the answer and types /exit. The
// transcript is the terminal output with escape sequences removed. It reads the environment it
// was given; it calls no provider.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const driver = path.resolve(here, "../../../packages/cli/scripts/tui-e2e/screen_pty.py");
const [choice, project, transcriptOut] = process.argv.slice(2);
if (!["accept", "reduced"].includes(choice ?? "") || !project || !transcriptOut) {
  console.error("usage: node pty-walk.mjs <accept|reduced> <project-dir> <transcript-out>");
  process.exit(2);
}

const keep = ["PATH", "HOME", "OMEGA_HOME", "OMEGA_MODEL_BASE_URL", "OMEGA_MODEL", "OMEGA_MODEL_API_KEY",
  "OMEGA_NO_UPDATE_CHECK", "OMEGA_OFFLINE", "OMEGA_MODELS_DEV_REFRESH", "OMEGA_BRAIN_DIR", "TMPDIR"];
const env = { TERM: "xterm-256color", LANG: "en_US.UTF-8" };
for (const name of keep) if (process.env[name] !== undefined) env[name] = process.env[name];

const answerCard = choice === "accept" ? [["send", "\u001b[A"], ["quiet", 0.8, 3], ["send", "\r"]] : [["send", "\r"]];
const steps = [
  ["wait", "Trust check: do you trust this folder?", 60], ["quiet", 1, 5],
  ...answerCard,
  // The one line about safety; which one depends on the answer and on whether this computer can hold a command in the folder.
  ["wait", "Omega asks before it", 20],
  ["quiet", 1, 5],
  ["send", "what is in notes.txt?"], ["sleep", 0.5], ["send", "\r"],
  ["wait", "notes.txt says: hello", 60], ["quiet", 1.5, 10],
  ["send", "/status"], ["sleep", 0.5], ["send", "\r"],
  ["wait", choice === "accept" ? "folder: trusted (for this chat" : "folder: not trusted (for this chat", 20], ["quiet", 1, 5],
  ["send", "/exit\r"], ["wait", "session saved", 20], ["quiet", 1, 5]
];
const spec = { argv: ["omega", "chat", "--backend", "gateway"], cwd: project, env, cols: 100, rows: 34, steps };
const run = spawnSync("python3", ["-I", driver, JSON.stringify(spec)], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 240_000 });
if (run.error !== undefined) {
  console.error(`pty walk (${choice}): screen_pty.py did not run: ${run.error.message}`);
  process.exit(1);
}
let result;
try {
  result = JSON.parse(run.stdout);
} catch {
  console.error(run.stderr || `screen_pty.py exited ${run.status} without a result`);
  process.exit(1);
}
const raw = Buffer.from(result.raw, "base64").toString("utf8");
// Remove CSI, OSC and two-byte escape sequences; keep the text the terminal drew.
const plain = raw
  .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
  .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
  .replace(/\u001b[()][0-9A-Za-z]|\u001b[=>78DEHMNOZc]/g, "")
  .replace(/\r/g, "");
writeFileSync(transcriptOut, plain);
if (!result.ok || run.status !== 0) {
  console.error(`pty walk (${choice}): the screen did not show ${JSON.stringify(result.failedWait)}; transcript in ${transcriptOut}`);
  process.exit(1);
}
console.log(`pty walk (${choice}): ok, transcript in ${transcriptOut}`);
