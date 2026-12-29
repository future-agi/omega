// Starts the chat in this process for measure-chat.py and writes down what held its event loop: how long it stood still each time, which
// programs it waited for, and the largest JSON text that it read or wrote in one piece. Started as a program of its own and not with
// `node -r`, because the launcher takes a slower way in when Node was given an option.
const childProcess = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const { OMEGA_MEASURE_GAPS: file, OMEGA_MEASURE_PROGRAM: program } = process.env;
delete process.env.OMEGA_MEASURE_GAPS;
delete process.env.OMEGA_MEASURE_PROGRAM;
const seen = { gaps: [], waitedFor: [], json: 0 };

let last = performance.now();
setInterval(() => {
  const now = performance.now();
  if (now - last > 20) seen.gaps.push([Math.round(last), Math.round(now - last)]);
  last = now;
}, 2).unref();

for (const name of ["spawnSync", "execFileSync", "execSync"]) {
  const real = childProcess[name];
  childProcess[name] = function (command, ...given) {
    const args = Array.isArray(given[0]) ? given[0].slice(0, 4) : [];
    seen.waitedFor.push([path.basename(String(command)), ...args].join(" ").slice(0, 80));
    return real.call(this, command, ...given);
  };
}
syncBuiltinESMExports();

const { parse, stringify } = JSON;
JSON.parse = function (text, ...given) {
  if (typeof text === "string" && text.length > seen.json) seen.json = text.length;
  return parse(text, ...given);
};
JSON.stringify = function (...given) {
  const text = stringify(...given);
  if (typeof text === "string" && text.length > seen.json) seen.json = text.length;
  return text;
};

setInterval(() => fs.writeFileSync(file, stringify(seen)), 250).unref();
process.argv[1] = program;
require(program);
