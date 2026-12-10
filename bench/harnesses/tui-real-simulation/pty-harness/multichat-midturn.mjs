/**
 * MULTI-CHAT mid-turn drive — leaving one chat while it is still working, and bad /resume args.
 *
 *   run 1  seed session A, /exit
 *   run 2  session B: start `!sleep 18` -> while BUSY press Ctrl-X -> does the picker open?
 *          -> resume session A mid-turn -> where does the in-flight shell output land?
 *          -> /resume chat-does-not-exist   (is a bad switch explained?)
 *          -> /resume 99                    (index out of range)
 *          -> /exit                         (does the epilogue print?)
 *
 * Control bytes are built from char codes: a literal ESC / 0x18 written into a source file is not
 * durable (file-writing tools strip them silently) and a probe that sends an EMPTY STRING reports
 * the product as broken. The assert below fails loudly instead of producing a false finding.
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
const OUT = valueAfter("--out", path.join(tmpdir(), "omega-multichat-midturn"));
mkdirSync(OUT, { recursive: true });

const COLS = 100, ROWS = 40;
const ESC = String.fromCharCode(27);
const ENTER = "\r";
const DOWN = ESC + "[B";
const CTRL_X = String.fromCharCode(24);
if (ESC.charCodeAt(0) !== 27 || CTRL_X.charCodeAt(0) !== 24 || DOWN.length !== 3) {
  throw new Error("control bytes did not survive into this file — every key result below would be a lie");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ws = mkdtempSync(path.join(tmpdir(), "omega-mcmt-"));
const WORK = path.join(ws, "work"), HOME = path.join(ws, "home");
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
    env: { ...process.env, HOME, OMEGA_HOME: path.join(HOME, ".omega"), TERM: "xterm-256color", LANG: "en_US.UTF-8", FORCE_COLOR: "1" }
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
    async key(s, ms = 900) { pty.write(s); await sleep(ms); await this.settle(); }
  };
}

const READY = /type a task|⏎ send/i;
const results = [];

async function main() {
  console.log("=== run 1: seed session A ===");
  let app = launch();
  if (!(await app.waitFor(READY, 300_000, "composer r1"))) { record("r1-startup-FAILED", app.screen()); process.exit(1); }
  await sleep(1200);
  await app.type("session-A-seed"); await app.key(ENTER, 4000);
  await app.waitFor(/session-A-seed/, 40_000, "A echo");
  await app.type("/exit"); await app.key(ENTER, 3000); await sleep(2500);
  try { app.pty.kill(); } catch { /* gone */ }
  await sleep(1500);

  console.log("=== run 2: mid-turn switch ===");
  app = launch();
  if (!(await app.waitFor(READY, 300_000, "composer r2"))) { record("r2-startup-FAILED", app.screen()); process.exit(1); }
  await sleep(1200);
  await app.type("session-B-seed"); await app.key(ENTER, 4000);
  await app.waitFor(/session-B-seed/, 40_000, "B echo");
  record("r2-B-seeded", app.screen());

  await app.type("!sleep 18"); await app.key(ENTER, 3000);
  const busy = /working…|agent working/.test(app.screen());
  results.push(`turn is BUSY before the switch = ${busy}`);
  record("r2-midturn-busy", app.screen());

  await app.key(CTRL_X, 3000);
  const pickerWhileBusy = /resume a session/.test(app.screen());
  results.push(`Ctrl-X WHILE BUSY opens the picker = ${pickerWhileBusy}`);
  record("r2-midturn-ctrlx", app.screen());

  if (pickerWhileBusy) {
    await app.key(DOWN, 800);
    await app.key(ENTER, 6000);
    record("r2-midturn-resumed-other", app.screen());
    await sleep(20_000); await app.settle();
    record("r2-after-inflight-settled", app.screen());
    await app.key(CTRL_X, 3000);
    record("r2-picker-after-midturn-switch", app.screen());
    await app.key(ESC, 1200);
  }

  // bad /resume arguments (arg-taking commands need a second Enter — RELEASE-READINESS-200 BLOCKER 2)
  await app.type("/resume chat-does-not-exist");
  await app.key(ENTER, 1500); await app.key(ENTER, 4000);
  record("r2-resume-unknown-id", app.screen());
  await app.type("/resume 99");
  await app.key(ENTER, 1500); await app.key(ENTER, 4000);
  record("r2-resume-index-out-of-range", app.screen());

  await app.type("/exit"); await app.key(ENTER, 3000); await sleep(3000);
  record("r2-exit-epilogue", app.scrollback().split("\n").slice(-12).join("\n"));
  record("RESULTS", results.join("\n"));
  try { app.pty.kill(); } catch { /* gone */ }
  console.log(`screens: ${OUT}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
