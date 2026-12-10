/**
 * MULTI-CHAT live drive — the way a user actually works across several chats.
 *
 *   run 1  fresh workspace -> send a message -> /exit          (session A is persisted)
 *   run 2  same workspace  -> send a message                   (session B is live)
 *          -> /sessions    (picker: B should be the current one)
 *          -> DOWN, Enter  (resume the OLDER session A)
 *          -> /sessions    (picker: A should now be current -- new turns save there)
 *          -> send a turn
 *          -> /new         (identity must return to B)
 *          -> /sessions    (picker: B current again)
 *
 * Runs from SOURCE through tsx, so no dist pin is involved (RELEASE-READINESS-200 lesson 1).
 * `--backend echo`: no provider, no spend, deterministic reply.
 */
import { spawn as ptySpawn } from "node-pty";
import xtermHeadless from "@xterm/headless";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const { Terminal } = xtermHeadless;
/* REPO derived from this file's own location — a personal absolute path here fails
 * `check:repository-hygiene` and makes the script unrunnable on any other machine. */
const REPO = resolve(HERE, "..", "..", "..", "..");

const argv = process.argv.slice(2);
const valueAfter = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const OUT = valueAfter("--out", path.join(tmpdir(), "omega-multichat-drive"));
mkdirSync(OUT, { recursive: true });

const COLS = 100, ROWS = 40;
// Control bytes come from char codes ON PURPOSE: a literal ESC / 0x18 in a source file is not
// durable (file-writing tools strip them silently), and a probe that sends an EMPTY STRING reports
// the product as broken. The assert fails loudly instead of lying.
const ESC = String.fromCharCode(27);
const ENTER = "\r";
const DOWN = ESC + "[B";
if (ESC.charCodeAt(0) !== 27 || DOWN.length !== 3) throw new Error("control bytes did not survive into this file");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const workspace = mkdtempSync(path.join(tmpdir(), "omega-multichat-"));
const WORK = path.join(workspace, "work"), HOME = path.join(workspace, "home");
mkdirSync(WORK, { recursive: true }); mkdirSync(HOME, { recursive: true });

let n = 0;
const record = (label, s) => { n += 1; writeFileSync(path.join(OUT, `${String(n).padStart(2, "0")}-${label}.txt`), `${s}\n`); console.log(`\n=========== ${label} ===========\n${s}\n`); };

function launch() {
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  const pty = ptySpawn(process.execPath, [
    path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"),
    "--tsconfig", path.join(REPO, "packages", "cli", "tsconfig.json"),
    path.join(REPO, "packages", "cli", "src", "index.ts"),
    "chat", "--backend", "echo", "--no-onboarding", "--trust-directory", "trusted"
  ], {
    name: "xterm-256color", cols: COLS, rows: ROWS, cwd: WORK,
    env: { ...process.env, HOME, OMEGA_HOME: path.join(HOME, ".omega"), TERM: "xterm-256color", LANG: "en_US.UTF-8", FORCE_COLOR: "1", NO_UPDATE_NOTIFIER: "1" }
  });
  let exited = false;
  const pending = [];
  pty.onData((d) => pending.push(new Promise((r) => term.write(d, r))));
  pty.onExit(() => { exited = true; });
  const view = (fromTop) => {
    const out = []; const buf = term.buffer.active;
    const start = fromTop ? 0 : buf.viewportY;
    const end = fromTop ? buf.length : buf.viewportY + ROWS;
    for (let y = start; y < end; y += 1) { const l = buf.getLine(y); if (l) out.push(l.translateToString(true).replace(/\s+$/, "")); }
    return out.join("\n").replace(/\n{3,}/g, "\n\n");
  };
  return {
    pty, screen: () => view(false), scrollback: () => view(true), exited: () => exited,
    async settle() { await Promise.all(pending.splice(0)); },
    async waitFor(re, ms, label) {
      const end = Date.now() + ms;
      while (Date.now() < end) { await this.settle(); if (re.test(view(true))) return true; if (exited) { await sleep(200); await this.settle(); return re.test(view(true)); } await sleep(250); }
      console.log(`!! timed out waiting for ${label ?? re}`); return false;
    },
    async type(t, per = 12) { for (const c of t) { pty.write(c); await sleep(per); } await sleep(150); },
    async key(s, ms = 800) { pty.write(s); await sleep(ms); await this.settle(); }
  };
}

const READY = /type a task|⏎ send|\/ commands/i;

async function main() {
  console.log("=== RUN 1: creating session A ===");
  let app = launch();
  if (!(await app.waitFor(READY, 300_000, "composer r1"))) { record("run1-startup-FAILED", app.screen()); process.exit(1); }
  await sleep(1200);
  await app.type("alpha-marker-one"); await app.key(ENTER, 4000);
  await app.waitFor(/alpha-marker-one/, 40_000, "alpha echo");
  record("run1-session-A-turn", app.screen());
  await app.type("/exit"); await app.key(ENTER, 3000); await sleep(2500);
  record("run1-exit-epilogue", app.scrollback().split("\n").slice(-14).join("\n"));
  try { app.pty.kill(); } catch { /* gone */ }
  await sleep(1500);

  console.log("=== RUN 2: session B + multi-chat switching ===");
  app = launch();
  if (!(await app.waitFor(READY, 300_000, "composer r2"))) { record("run2-startup-FAILED", app.screen()); process.exit(1); }
  await sleep(1200);
  await app.type("bravo-marker-two"); await app.key(ENTER, 4000);
  await app.waitFor(/bravo-marker-two/, 40_000, "bravo echo");
  record("run2-session-B-turn", app.screen());

  await app.type("/sessions"); await app.key(ENTER, 2500); await app.settle();
  record("run2-picker-before-resume", app.screen());
  await app.key(DOWN, 600);
  record("run2-picker-highlight-older", app.screen());
  await app.key(ENTER, 6000); await app.settle();
  record("run2-after-resume-A", app.screen());

  await app.type("/sessions"); await app.key(ENTER, 2500); await app.settle();
  record("run2-picker-AFTER-resume", app.screen());
  await app.key(ESC, 1200);

  await app.type("charlie-marker-three"); await app.key(ENTER, 4000);
  await app.waitFor(/charlie-marker-three/, 40_000, "charlie echo");
  record("run2-turn-after-resume", app.screen());

  await app.type("/new"); await app.key(ENTER, 2500);
  record("run2-after-new", app.screen());
  await app.type("/sessions"); await app.key(ENTER, 2500); await app.settle();
  record("run2-picker-after-new", app.screen());
  await app.key(ESC, 1200);
  await app.type("/exit"); await app.key(ENTER, 3000); await sleep(2500);
  record("run2-exit-epilogue", app.scrollback().split("\n").slice(-14).join("\n"));
  try { app.pty.kill(); } catch { /* gone */ }
  console.log(`\nscreens: ${OUT}\nworkspace: ${workspace}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
