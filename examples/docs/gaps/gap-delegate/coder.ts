// The stand-in coding CLI the delegated-work examples run as a worker: a Node program that reads
// its task on stdin, makes a canned edit for the lane the task names, and reports what it did as
// OMEGA_TURN lines on stdout. No model is involved. Any coding CLI that edits files in its working
// directory can take its place.
const EDITS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  discount: {
    "src/price.js": [
      "export function total(items) {",
      "  const sum = items.reduce((acc, item) => acc + item.cents * item.qty, 0);",
      "  return sum >= 10_000 ? Math.round(sum * 0.9) : sum;",
      "}",
      ""
    ].join("\n"),
    "test/price.js": [
      'import assert from "node:assert/strict";',
      'import { total } from "../src/price.js";',
      "assert.equal(total([{ cents: 250, qty: 2 }]), 500);",
      "assert.equal(total([{ cents: 5000, qty: 2 }]), 9000);",
      ""
    ].join("\n")
  },
  currency: {
    "src/format.js": [
      "export function money(cents) {",
      "  return `$${(cents / 100).toFixed(2)}`;",
      "}",
      ""
    ].join("\n"),
    "test/format.js": [
      'import assert from "node:assert/strict";',
      'import { money } from "../src/format.js";',
      'assert.equal(money(1234), "$12.34");',
      ""
    ].join("\n")
  }
};

export const CODER = [
  "const { readFileSync, writeFileSync } = require('node:fs');",
  `const edits = ${JSON.stringify(EDITS)};`,
  "const task = readFileSync(0, 'utf8');",
  "const lane = Object.keys(edits).find((name) => task.includes(name));",
  "const say = (event) => console.log('OMEGA_TURN ' + JSON.stringify(event));",
  "if (lane === undefined) {",
  "  say({ kind: 'result', content: 'no lane matched', evidenceRefs: ['task:unmatched'] });",
  "  process.exit(1);",
  "}",
  "const files = Object.keys(edits[lane]);",
  "say({ kind: 'progress', content: 'editing ' + files.join(', '), artifactRefs: files });",
  "for (const file of files) writeFileSync(file, edits[lane][file]);",
  "say({ kind: 'result', content: lane + ' done', evidenceRefs: files.map((f) => 'file:' + f) });"
].join("\n");
