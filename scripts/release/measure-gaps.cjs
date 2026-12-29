// Starts the chat in this process and writes down when its event loop stood still, for measure-chat.py. Started as a program of its own and
// not with `node -r`, because the launcher takes a slower way in when Node was given an option.
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");

const { OMEGA_MEASURE_GAPS: file, OMEGA_MEASURE_PROGRAM: program } = process.env;
delete process.env.OMEGA_MEASURE_GAPS;
delete process.env.OMEGA_MEASURE_PROGRAM;
const gaps = [];
let last = performance.now();
setInterval(() => {
  const now = performance.now();
  if (now - last > 20) gaps.push([Math.round(last), Math.round(now - last)]);
  last = now;
}, 4).unref();
setInterval(() => fs.writeFileSync(file, JSON.stringify(gaps)), 250).unref();
process.argv[1] = program;
require(program);
