// Drive the terminal agent from a script: send lines to `omega chat --json` and read back one JSON
// record per turn or slash command. Run from the root of your Omega checkout.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const OMEGA = resolve("packages/cli/dist/index.js"); // (1) `omega` from your checkout

export type ChatRecord = Record<string, any>;
type ChatOptions = { args?: string[]; env?: NodeJS.ProcessEnv };

/** Send `lines` to a new `omega chat --json` session in `cwd`; EOF ends the session. */
export async function chat(cwd: string, lines: readonly string[], options: ChatOptions = {}) {
  const { args = ["--backend", "echo"], env = process.env } = options;
  const child = spawn(process.execPath, [OMEGA, "chat", "--json", ...args], { cwd, env });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stdin.end(`${lines.join("\n")}\n`); // (2) one turn or slash command per line
  const code = await new Promise((done) => child.on("close", done));
  if (code !== 0) throw new Error(`omega chat exited with ${code}`);
  const json = out.split("\n").filter((line) => line.startsWith("{"));
  return json.map((line) => JSON.parse(line) as ChatRecord);
}

/** The backend flags: `OMEGA_LIVE_MODEL=<vendor>:<model>` picks a real model, else echo. */
export function backendArgs(live = process.env.OMEGA_LIVE_MODEL): string[] {
  if (!live) return ["--backend", "echo"]; // (3) keyless: the reply repeats your text
  const at = live.indexOf(":");
  if (at === -1) return ["--backend", live];
  return ["--backend", live.slice(0, at), "--model", live.slice(at + 1)];
}

export async function main() {
  const records = await chat(process.cwd(), ["hello there"], { args: backendArgs() });
  console.log(records.find((record) => record.turn === 1)?.content);
  return records;
}

if (process.argv[1] === import.meta.filename) await main();
