// Drive the INSTALLED clean-room `omega chat` through node-pty -- the same mechanism the
// 10k-campaign harness uses, which is known to submit correctly with "\r".
// usage: node rehearse-tui-drive.cjs <cleanroomDir> <nodeBinDir> "<question>"
const pty = require("node-pty");
const fs = require("node:fs");

const [, , CR, NODEBIN, QUESTION] = process.argv;
const OUT = `${CR}/pty-transcript.txt`;
let buf = "";
const t0 = Date.now();
const marks = [];
const mark = (m) => { marks.push(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`); console.log(marks.at(-1)); };

const term = pty.spawn(`${CR}/prefix/bin/omega`, ["chat", "--backend", "codex", "--model", "gpt-5.6-terra"], {
  name: "xterm-256color",
  cols: 130,
  rows: 45,
  cwd: `${CR}/work`,
  env: {
    HOME: `${CR}/home`,
    PATH: `${CR}/prefix/bin:${NODEBIN}:/usr/bin:/bin`,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
  },
});

const plain = () => buf.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
term.onData((d) => { buf += d; });

let trusted = false, asked = false, answered = false, exited = false;
term.onExit(({ exitCode }) => { exited = true; mark(`pty exit ${exitCode}`); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (re, timeoutMs) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !exited) {
    if (re.test(plain())) return true;
    await sleep(300);
  }
  return false;
};

(async () => {
  if (await waitFor(/trust this directory/, 30000)) { mark("trust gate shown"); }
  await sleep(1500);
  term.write("t");
  trusted = true;
  mark("sent: t (trust)");

  // wait for the IDLE composer before typing a single character
  await waitFor(/type a task, or \/help/, 30000);
  mark("composer idle");
  await sleep(1200);

  term.write(QUESTION);
  await sleep(800);
  term.write("\r");
  asked = true;
  mark("sent question + Enter");

  answered = await waitFor(/Annual Recurring|annual recurring/i, 120000);
  mark(answered ? "ANSWER RENDERED" : "NO ANSWER within 120s");

  await sleep(2500);
  term.write("/exit");
  await sleep(600);
  term.write("\r");
  mark("sent /exit");

  const saved = await waitFor(/session saved|resume: omega chat/, 25000);
  mark(saved ? "session saved line seen" : "no session-saved line");

  await sleep(1500);
  if (!exited) { term.kill(); }
  fs.writeFileSync(OUT, plain());
  console.log("---MARKS---");
  console.log(marks.join("\n"));
  console.log("---RESULT---");
  console.log(JSON.stringify({ trusted, asked, answered, saved, transcript: OUT }));
  process.exit(answered ? 0 : 3);
})();
