/**
 * Drive the REAL `omega chat` TUI in a REAL PTY and measure the two surfaces where a terminal loses
 * a user's trust: the composer's INPUT INTEGRITY and the CONSENT prompts.
 *
 * The product is launched from SOURCE (`tsx packages/cli/src/index.ts chat`), so the run measures the
 * working tree rather than a stale `dist/`. Screen reconstruction reuses this harness's own headless
 * xterm viewport (`live-screen.mjs`), so every assertion is made against the SCREEN the operator sees
 * — never against a scrollback byte tail that can hold several frames at once.
 *
 *   node composer-consent-live-drive.mjs <label> [paste|history|trust ...]
 *
 * Exit 0 = every scenario passed. Screens and a JSON result file are written to $DRIVE_OUT.
 */
import { spawn } from "node-pty";
import { createLiveScreen } from "./live-screen.mjs";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const LABEL = process.argv[2] ?? "run";
const REQUESTED = process.argv.slice(3);
const SCENARIOS = new Set(REQUESTED.length > 0 ? REQUESTED : ["trust", "paste", "history", "ansi"]);
const OUT = process.env.DRIVE_OUT ?? join(tmpdir(), `tui-drive-${LABEL}`);
mkdirSync(OUT, { recursive: true });

const ESC = "";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
const BEL = String.fromCharCode(7);
const COLS = 110;
const ROWS = 38;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "omega-tui-drive-"));
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  writeFileSync(join(dir, "work", "README.md"), "# scratch\n");
  return dir;
}

function launch(dir) {
  const screen = createLiveScreen({ columns: COLS, rows: ROWS });
  let raw = "";
  const term = spawn(process.execPath, [
    join(REPO, "node_modules", "tsx", "dist", "cli.mjs"),
    // The product is launched from a temp workspace, so tsx would never find the package tsconfig on
    // its own and would fall back to the CLASSIC JSX transform ("React is not defined" on first paint).
    "--tsconfig", join(REPO, "packages", "cli", "tsconfig.json"),
    join(REPO, "packages", "cli", "src", "index.ts"),
    "chat",
    "--backend", "vertex"
  ], {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd: join(dir, "work"),
    env: {
      ...process.env,
      HOME: join(dir, "home"),
      OMEGA_HOME: join(dir, "home", ".omega"),
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      FORCE_COLOR: "1"
    }
  });
  let exited = false;
  term.onData((d) => { raw += d; screen.write(d); });
  term.onExit(() => { exited = true; });
  return {
    term,
    raw: () => raw,
    exited: () => exited,
    view: () => screen.drain(),
    async type(text, perCharMs = 12) {
      for (const ch of text) { term.write(ch); await sleep(perCharMs); }
    },
    async waitFor(re, timeoutMs) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end && !exited) {
        if (re.test(await screen.drain())) return true;
        await sleep(200);
      }
      return false;
    }
  };
}

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}\n        ${detail}`);
};

/** Always keep the raw byte stream and the reconstructed screen — a failed drive must be diagnosable. */
async function dump(app, name) {
  writeFileSync(join(OUT, `${name}-raw.txt`), app.raw());
  writeFileSync(join(OUT, `${name}-view.txt`), await app.view());
}

/** Answer the first-run trust ceremony with its SAFE outcome (Esc = run reduced) so a run can proceed. */
async function clearTrust(app) {
  if (await app.waitFor(/trust check|trust this directory/i, 60_000)) {
    app.term.write(ESC);
    await sleep(800);
  }
}

/** Ground truth for the trust ceremony: the recorded decision log, not a screen line. */
function recordedTrust(dir) {
  const path = join(dir, "home", ".omega", "directory-trust", "decisions.json");
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8");
}

async function scenarioTrust() {
  const dir = newWorkspace();
  const app = launch(dir);
  try {
    if (!(await app.waitFor(/trust check|trust this directory/i, 60_000))) {
      await dump(app, "trust-missing");
      record("trust · ceremony appears on a new directory", false, "no ceremony within 60s");
      return;
    }
    record("trust · ceremony appears on a new directory", true, "shown");
    // The exact gesture that once granted a persisted grant: a sentence, one reflex key, Enter.
    await app.type("stop, run the tests first");
    await sleep(400);
    app.term.write("\t");
    await sleep(400);
    app.term.write("\r");
    await sleep(1500);
    const view = await app.view();
    writeFileSync(join(OUT, "trust-screen.txt"), view);
    const log = recordedTrust(dir) ?? "";
    const granted = /"?trusted"?/.test(log) && !/"reduced"/.test(log);
    record("trust · sentence + Tab + Enter never RECORDS trust", !granted,
      `decision-log=${log.replace(/\s+/g, " ").slice(0, 200) || "(none written)"}`);
  } finally {
    app.term.kill();
  }
}

async function scenarioPaste() {
  const app = launch(newWorkspace());
  try {
    await clearTrust(app);
    if (!(await app.waitFor(/type a task|\/ commands|\/help/i, 120_000))) {
      record("paste · composer ready", false, "composer never appeared");
      return;
    }
    await sleep(1000);
    // A REAL bracketed paste of terminal output, carrying the control bytes a log line picks up.
    // (Escape SEQUENCES are covered by the `ansi` scenario: today they kill the process at Ink's
    // stdin boundary, before any Omega code runs, so they cannot be measured here.)
    const payload = `ERROR${BEL} build failed\nretry with --verbose`;
    app.term.write(`${PASTE_START}${payload}${PASTE_END}`);
    await sleep(1500);
    const view = await app.view();
    writeFileSync(join(OUT, "paste-screen.txt"), view);
    const hasText = view.includes("ERROR") && view.includes("build failed") && view.includes("--verbose");
    const litter = /\[200~|\[201~/.test(view);
    record("paste · a bracketed paste lands as plain text with no marker litter", hasText && !litter,
      `payload-visible=${hasText} marker-litter=${litter}`);
  } finally {
    app.term.kill();
  }
}

/**
 * PRODUCT DEFECT PROBE (not this lane's code): pasting COLOURED terminal output kills the TUI.
 *
 * Ink 6.8's `parse-keypress` maps an SGR chunk such as `ESC[31m` to `{ ctrl: true, name: undefined }`,
 * and `useInput` then calls `input.startsWith(...)` on that `undefined`. The TypeError escapes through
 * the stdin listener and the process dies — every mounted `useInput` in the tree crashes the same way,
 * so no component can guard it. The fix belongs where Ink is handed its input stream (`entry.tsx`).
 */
async function scenarioAnsi() {
  const app = launch(newWorkspace());
  try {
    await clearTrust(app);
    if (!(await app.waitFor(/type a task|\/ commands|\/help/i, 120_000))) {
      record("ansi · composer ready", false, "composer never appeared");
      return;
    }
    await sleep(1000);
    app.term.write(`${PASTE_START}${ESC}[31mERROR${ESC}[0m build failed${PASTE_END}`);
    await sleep(2500);
    const view = await app.view();
    writeFileSync(join(OUT, "ansi-screen.txt"), view);
    const died = app.exited() || /TypeError|Cannot read properties of undefined/.test(view);
    record("ansi · pasting COLOURED output does not kill the TUI", !died,
      died
        ? "process died — Ink 6.8 useInput: input.startsWith on undefined (fix belongs in entry.tsx, outside this lane)"
        : "survived");
  } finally {
    app.term.kill();
  }
}

async function scenarioHistory() {
  const app = launch(newWorkspace());
  try {
    await clearTrust(app);
    if (!(await app.waitFor(/type a task|\/ commands|\/help/i, 120_000))) {
      record("history · composer ready", false, "composer never appeared");
      return;
    }
    await sleep(1000);
    // One entry in history, bought with a LOCAL slash command (no model spend).
    await app.type("/help", 25);
    await sleep(500);
    app.term.write("\r");
    await sleep(2000);
    const draft = "half-written thought I still want";
    await app.type(draft, 10);
    await sleep(800);
    const before = await app.view();
    record("history · a burst-typed draft reaches the composer intact", before.includes(draft),
      before.includes(draft) ? "all characters present" : "characters were lost");
    app.term.write(UP);
    await sleep(900);
    const recalled = await app.view();
    app.term.write(DOWN);
    await sleep(900);
    const after = await app.view();
    writeFileSync(join(OUT, "history-screens.txt"),
      `--typed--\n${before}\n\n--after-up--\n${recalled}\n\n--after-down--\n${after}\n`);
    record("history · ↑ then ↓ gives the in-progress draft back", after.includes(draft),
      after.includes(draft) ? "draft restored" : "draft destroyed by history navigation");
  } finally {
    app.term.kill();
  }
}

const run = async () => {
  if (SCENARIOS.has("trust")) await scenarioTrust();
  if (SCENARIOS.has("paste")) await scenarioPaste();
  if (SCENARIOS.has("history")) await scenarioHistory();
  if (SCENARIOS.has("ansi")) await scenarioAnsi();
  writeFileSync(join(OUT, `results-${LABEL}.json`), JSON.stringify({ label: LABEL, results }, null, 2));
  console.log(`\nevidence: ${OUT}`);
  process.exit(results.every((r) => r.pass) ? 0 : 1);
};
run().catch((err) => { console.error(err); process.exit(2); });
