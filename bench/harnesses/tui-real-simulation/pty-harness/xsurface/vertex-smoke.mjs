/**
 * Vertex smoke: does `omega chat --backend vertex` (the DIST build) actually answer?
 * Prints the raw final screen. Asserts nothing; a human reads it.
 */
import { spawn } from "node-pty";
import { createLiveScreen } from "../live-screen.mjs";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../../..");
const DIST = join(REPO, "packages/cli/dist/index.js");
// ENV-ONLY. A credential path in tracked source names one person's disk: everyone else ran this
// smoke with no service account at all and read the resulting failure as a Vertex problem.
const SA = process.env.OMEGA_XSURFACE_SA ?? process.env.GOOGLE_APPLICATION_CREDENTIALS ?? "";
const OUT = process.env.DRIVE_OUT ?? join(tmpdir(), "vertex-smoke");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = mkdtempSync(join(tmpdir(), "omega-vsmoke-"));
mkdirSync(join(dir, "home"), { recursive: true });
mkdirSync(join(dir, "work"), { recursive: true });

const screen = createLiveScreen({ columns: 100, rows: 40 });
let raw = "";
const term = spawn(process.execPath, [DIST, "chat", "--backend", "vertex", "--no-onboarding", "--trust-directory", "trusted"], {
  name: "xterm-256color",
  cols: 100,
  rows: 40,
  cwd: join(dir, "work"),
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(dir, "home"),
    OMEGA_HOME: join(dir, "home", ".omega"),
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    FORCE_COLOR: "1",
    GOOGLE_APPLICATION_CREDENTIALS: SA
  }
});
let exited = null;
term.onData((d) => { raw += d; screen.write(d); });
term.onExit((e) => { exited = e; });

const t0 = Date.now();
for (let i = 0; i < 120 && exited === null; i++) {
  await sleep(500);
  const s = screen.text();
  if (i > 6 && /type a task/i.test(s)) break;
}
writeFileSync(join(OUT, "01-startup.txt"), screen.text());
console.log("=== STARTUP (t+" + ((Date.now() - t0) / 1000).toFixed(1) + "s) ===");
console.log(screen.text());

if (exited === null) {
  term.write("What is 17 times 23? Answer with the number only.\r");
  for (let i = 0; i < 180 && exited === null; i++) {
    await sleep(1000);
    if (/391/.test(screen.text())) break;
  }
  writeFileSync(join(OUT, "02-answer.txt"), screen.text());
  console.log("=== AFTER PROMPT (t+" + ((Date.now() - t0) / 1000).toFixed(1) + "s) ===");
  console.log(screen.text());
  term.write("/cost\r");
  await sleep(6000);
  writeFileSync(join(OUT, "03-cost.txt"), screen.text());
  console.log("=== /cost ===");
  console.log(screen.text());
}
writeFileSync(join(OUT, "raw.bin"), raw);
try { term.kill(); } catch { /* already gone */ }
console.log("exit:", JSON.stringify(exited));
process.exit(0);
