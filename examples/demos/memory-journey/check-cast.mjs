#!/usr/bin/env node
// Check an asciicast v2 file the driver wrote: the header, every event's shape and order, and a full replay
// through a headless terminal of the cast's size. Prints the step captions (the "m" markers) and, with
// --screens, the screen as it stood at each caption change.
//
//   node examples/demos/memory-journey/check-cast.mjs .omega/demo/memory-journey.cast [--screens]
import { readFileSync } from "node:fs";
import xterm from "@xterm/headless";

const file = process.argv[2];
const screens = process.argv.includes("--screens");
if (!file) {
  console.error("usage: check-cast.mjs <file.cast> [--screens]");
  process.exit(2);
}
const problems = [];
const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
let header;
try {
  header = JSON.parse(lines[0]);
} catch {
  problems.push("line 1 is not JSON");
}
if (header) {
  if (header.version !== 2) problems.push(`header version is ${header.version}, not 2`);
  for (const key of ["width", "height"]) if (!Number.isInteger(header[key]) || header[key] <= 0) problems.push(`header ${key} is not a positive integer`);
}
const term = new xterm.Terminal({ cols: header?.width ?? 80, rows: header?.height ?? 24, scrollback: 0, allowProposedApi: true });
const write = (data) => new Promise((resolve) => term.write(data, resolve));
const screen = () => {
  const buffer = term.buffer.active;
  const out = [];
  for (let row = 0; row < term.rows; row += 1) out.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "");
  return out.join("\n");
};
let last = -1;
let output = 0;
const markers = [];
for (let i = 1; i < lines.length; i += 1) {
  let event;
  try {
    event = JSON.parse(lines[i]);
  } catch {
    problems.push(`line ${i + 1} is not JSON`);
    continue;
  }
  if (!Array.isArray(event) || event.length !== 3 || typeof event[0] !== "number" || typeof event[1] !== "string" || typeof event[2] !== "string") {
    problems.push(`line ${i + 1} is not [time, code, data]`);
    continue;
  }
  if (event[0] < last) problems.push(`line ${i + 1} goes back in time`);
  last = event[0];
  if (event[1] === "o") {
    output += 1;
    await write(event[2]);
  } else if (event[1] === "m") {
    if (screens && markers.length) console.log(`--- screen before "${event[2]}" ---\n${screen()}\n`);
    markers.push({ at: event[0], label: event[2] });
  } else if (!["i", "r"].includes(event[1])) {
    problems.push(`line ${i + 1} has unknown event code ${event[1]}`);
  }
}
if (screens) console.log(`--- last screen ---\n${screen()}\n`);
const captionRow = term.buffer.active.getLine(term.buffer.active.viewportY + term.rows - 1)?.translateToString(true).trim() ?? "";
console.log(`asciicast v${header?.version} ${header?.width}x${header?.height}: ${output} output events, ${markers.length} captions, ${last.toFixed(1)} s`);
for (const marker of markers) console.log(`  ${marker.at.toFixed(1).padStart(7)} s  ${marker.label}`);
console.log(`caption row at the end: ${captionRow || "(empty)"}`);
if (output === 0) problems.push("no output events");
if (problems.length) {
  for (const problem of problems.slice(0, 20)) console.error(`problem: ${problem}`);
  process.exit(1);
}
console.log("cast ok");
