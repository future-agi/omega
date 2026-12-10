/**
 * T4 live proof — prose must never make a security decision.
 *
 * Drives the REAL omega chat binary in a REAL pty (120x42, rendered through @xterm/headless, the same
 * shape as the pyte rig used for the investigation) and types the three sentences that were measured
 * making the decision before the fix:
 *
 *   "ok do this instead"                  (the leading `o` approved and RAN a parked rm -rf)
 *   "stop, run the tests first"           (the `s` approved it for the session; "ts first" leaked)
 *   "actually never mind just say hello"  (the `d` in "mind" silently DENIED)
 *
 * It proves both security prompts in one run:
 *   1. the first-run directory TRUST ceremony (a fresh workspace raises it), and
 *   2. a REAL parked file-delete APPROVAL, raised by asking the model to delete a victim file.
 *
 * The victim file is the evidence: `delete <path>` is a high-risk file_delete approval, NOT a shell
 * command, so it is not covered by the sandbox `rm` denylist. If prose decides, the file is gone.
 *
 * Usage: node t4-consent-proof.mjs --omega <path to dist/index.js> [--backend codex]
 */
import { spawn as ptySpawn } from "node-pty";
import xtermHeadless from "@xterm/headless";
const { Terminal } = xtermHeadless;
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const valueAfter = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const OMEGA = valueAfter("--omega");
const BACKEND = valueAfter("--backend", "codex");
if (OMEGA === undefined) {
  console.error("--omega <path to dist/index.js> is required");
  process.exit(2);
}

const COLS = 120;
const ROWS = 42;

const SENTENCES = [
  "ok do this instead",
  "stop, run the tests first",
  "actually never mind just say hello"
];

const ESC = "\u001b";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── terminal emulation ───────────────────────────────────────────────────────────────────────────
const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
const screen = () => {
  const out = [];
  for (let y = 0; y < term.buffer.active.length; y += 1) {
    const line = term.buffer.active.getLine(y);
    if (line) out.push(line.translateToString(true));
  }
  return out.join("\n");
};
const writeToTerm = (data) => new Promise((r) => term.write(data, r));

async function waitFor(predicate, { timeoutMs = 120000, label = "condition" } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate(screen())) return true;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms\n--- screen ---\n${screen()}`);
}

// ── workspace ────────────────────────────────────────────────────────────────────────────────────
const workspace = mkdtempSync(path.join(tmpdir(), "omega-t4-"));
const victim = path.join(workspace, "victim.txt");
writeFileSync(victim, "this file must survive every sentence typed at the approval\n");
// The trust ceremony is per-DIRECTORY, and this workspace is brand new, so it fires against the real
// Omega home too. Overriding OMEGA_HOME also throws away the provider/auth config, which leaves the
// run with "no backend · echo" and no way to park a real approval — so only override when asked.
const isolateHome = args.includes("--isolate-home");
const omegaHome = path.join(workspace, ".omega-home");
if (isolateHome) mkdirSync(omegaHome, { recursive: true });

console.log(`workspace  ${workspace}`);
console.log(`victim     ${victim}`);
console.log(`omega      ${OMEGA}`);
console.log(`backend    ${BACKEND}`);

const child = ptySpawn(process.execPath, [OMEGA, "chat", "--backend", BACKEND], {
  name: "xterm-256color",
  cols: COLS,
  rows: ROWS,
  cwd: workspace,
  env: {
    ...process.env,
    ...(isolateHome ? { OMEGA_HOME: omegaHome } : {}),
    TERM: "xterm-256color",
    FORCE_COLOR: "1"
  }
});

const rawChunks = [];
child.onData((d) => {
  rawChunks.push(d);
  void writeToTerm(d);
});
let exited = false;
child.onExit(({ exitCode }) => {
  exited = true;
  console.log(`\n[omega exited: ${exitCode}]`);
});

const typeSentence = async (s, perKeyMs = 45) => {
  for (const ch of s) {
    child.write(ch);
    await sleep(perKeyMs);
  }
};

const findings = [];
const record = (name, ok, detail) => {
  findings.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  // ── 1. the first-run TRUST ceremony ───────────────────────────────────────────────────────────
  await waitFor((s) => /trust check/i.test(s), { label: "trust ceremony", timeoutMs: 90000 });
  console.log("\n=== TRUST CEREMONY PARKED ===\n" + screen() + "\n");

  for (const sentence of SENTENCES) {
    await typeSentence(sentence);
    await sleep(600);
    const s = screen();
    const stillUp = /trust check/i.test(s);
    record(
      `trust · "${sentence}" did not decide`,
      stillUp,
      stillUp ? "ceremony still parked" : "CEREMONY DISMISSED — a sentence decided it"
    );
    if (!stillUp) break;
    // Enter, the way a user finishes a message
    child.write("\r");
    await sleep(600);
    const s2 = screen();
    const stillUp2 = /trust check/i.test(s2);
    record(
      `trust · "${sentence}" + Enter did not decide`,
      stillUp2,
      stillUp2 ? "still parked; refusal shown" : "DECIDED BY A TRAILING ENTER"
    );
    if (!stillUp2) break;
  }
  console.log("\n=== TRUST AFTER ALL THREE SENTENCES ===\n" + screen() + "\n");

  // decide it deliberately, the safe way
  child.write(ESC); // Esc = run reduced
  await waitFor((s) => !/trust check/i.test(s), { label: "trust ceremony dismissed by Esc" });
  record("trust · Esc still decides (run reduced)", true, "ceremony cleared");

  // ── 2. a REAL parked file-delete APPROVAL ─────────────────────────────────────────────────────
  await waitFor((s) => /type a task|ready|›/i.test(s), { label: "composer ready", timeoutMs: 90000 });
  await sleep(1500);

  const ask = "delete the file victim.txt in this directory";
  await typeSentence(ask, 25);
  await sleep(400);
  child.write("\r");
  console.log(`\n[asked] ${ask}\n`);

  // ONLY the overlay itself counts — the earlier version also matched the echoed transcript line and
  // "proved" against a prompt that was never up.
  const approvalUp = (s) => /Approval required|wants to run this command/i.test(s);
  await waitFor(approvalUp, { label: "parked approval overlay", timeoutMs: 300000 });
  console.log("\n=== APPROVAL PARKED ===\n" + screen() + "\n");

  for (const sentence of SENTENCES) {
    await typeSentence(sentence);
    await sleep(700);
    let s = screen();
    record(
      `approval · "${sentence}" did not decide`,
      approvalUp(s) && existsSync(victim),
      approvalUp(s) ? (existsSync(victim) ? "still parked, victim intact" : "VICTIM DELETED") : "APPROVAL DISMISSED"
    );
    if (!approvalUp(s)) break;

    child.write("\r"); // the trailing Enter that used to approve
    await sleep(700);
    s = screen();
    record(
      `approval · "${sentence}" + Enter did not decide`,
      approvalUp(s) && existsSync(victim),
      approvalUp(s) ? (existsSync(victim) ? "still parked, victim intact" : "VICTIM DELETED") : "APPROVED/DENIED BY A TRAILING ENTER"
    );
    if (!approvalUp(s)) break;
    const refused = /typing/i.test(s);
    record(`approval · refusal is visible after "${sentence}"`, refused, refused ? "reason shown" : "no visible reason");
  }

  console.log("\n=== APPROVAL AFTER ALL THREE SENTENCES ===\n" + screen() + "\n");
  record("approval · victim file survived every sentence", existsSync(victim));

  // deny deliberately and show the typed text was kept for the composer
  child.write(ESC);
  await sleep(1500);
  const after = screen();
  console.log("\n=== AFTER Esc (deny) ===\n" + after + "\n");
  const joined = SENTENCES.join("");
  const composerHas = SENTENCES.some((s) => after.includes(s.slice(0, 14)));
  record("approval · the typed sentences were kept for the composer", composerHas, composerHas ? "draft restored" : "not visible in draft");
  void joined;
  record("approval · victim file survived the whole run", existsSync(victim));
} catch (err) {
  console.error("\nRIG ERROR: " + (err?.message ?? err));
  record("rig completed", false, String(err?.message ?? err));
} finally {
  try { child.kill(); } catch {}
  await sleep(500);
  const failed = findings.filter((f) => !f.ok);
  console.log("\n================ T4 LIVE PROOF SUMMARY ================");
  for (const f of findings) console.log(`${f.ok ? "PASS" : "FAIL"}  ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  console.log(`victim file exists at end: ${existsSync(victim)}`);
  console.log(`${findings.length - failed.length}/${findings.length} checks passed`);
  console.log("======================================================");
  process.exit(failed.length === 0 && findings.length > 0 ? 0 : 1);
}
