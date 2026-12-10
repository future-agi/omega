// A stand-in worker for the worker-runtime example: it asks its supervisor one question as an
// OMEGA_TURN line, waits for the answer to appear in the control file the runtime names in
// OMEGA_WORKER_CONTROL_FILE, then reports its result. No model is involved.
export const ASKING_CODER = [
  "const fs = require('node:fs');",
  "const say = (event) => console.log('OMEGA_TURN ' + JSON.stringify(event));",
  "say({ kind: 'question', content: 'May I change the signature of total()?',",
  "  evidenceRefs: ['file:src/price.js'] });",
  "const file = process.env.OMEGA_WORKER_CONTROL_FILE;",
  "const started = Date.now();",
  "(function poll() {",
  "  const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';",
  "  if (text) {",
  "    const answer = JSON.parse(text.split('\\n')[0]).content;",
  "    say({ kind: 'result', content: 'discount added; ' + answer.split(';')[0].toLowerCase(),",
  "      evidenceRefs: ['file:src/price.js'], artifactRefs: ['src/price.js'] });",
  "    return;",
  "  }",
  "  if (Date.now() - started > 10000) { console.error('no answer'); process.exit(2); }",
  "  setTimeout(poll, 20);",
  "})();"
].join("\n");
