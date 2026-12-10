import { writeFileSync } from "node:fs";
import { renderExactPtyCaptureWithXterm } from "./xterm-screen.mjs";

const rawPath = process.argv[2];
let outPath;
let columns = Number(process.env.TUI_SIM_COLS ?? 100);
let rows = Number(process.env.TUI_SIM_ROWS ?? 40);

for (let index = 3; index < process.argv.length; index += 1) {
  const arg = process.argv[index];
  if (arg === "--cols") columns = Number(process.argv[++index] ?? columns);
  else if (arg === "--rows") rows = Number(process.argv[++index] ?? rows);
  else if (arg === "--out") outPath = process.argv[++index];
  else if (arg === "--help" || arg === "-h") {
    console.error("usage: node xterm-snapshot.mjs <raw-capture> [--out file] [--cols n] [--rows n]");
    process.exit(2);
  } else if (outPath === undefined && !arg.startsWith("--")) outPath = arg;
  else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

if (rawPath === undefined) {
  console.error("usage: node xterm-snapshot.mjs <raw-capture> [--out file] [--cols n] [--rows n]");
  process.exit(2);
}

function emit(output) {
  const serialized = `${JSON.stringify(output, null, 2)}\n`;
  if (outPath !== undefined) writeFileSync(outPath, serialized);
  process.stdout.write(serialized);
}

try {
  const output = await renderExactPtyCaptureWithXterm(rawPath, { columns, rows });
  emit(output);
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  const output = {
    protocol: "omega-pty-xterm-screen/v1",
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
  emit(output);
  process.exitCode = 1;
}
