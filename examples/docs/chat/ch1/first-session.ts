// The first session the chat/index page shows: one turn in line mode (`--no-tui`) on the offline
// echo backend, in a new project with a fresh home directory. Prints the transcript with the
// project path and the session id masked, and without the last line: it names the OMEGA_ settings of the
// start, and only this run has some. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/first-session.ts
import { cleanEnv, mask, omega, sandbox } from "./chat-cli.ts";

export async function main() {
  const box = sandbox();
  try {
    const run = await omega(["chat", "--backend", "echo", "--no-tui"], {
      cwd: box.project,
      env: cleanEnv(box.home),
      input: "hello there\n"
    });
    const transcript = ['$ echo "hello there" | omega chat --backend echo --no-tui', mask(run.stdout, box).trimEnd().replace(/\nKeep OMEGA_[^\n]* set as now\.$/, "")].join("\n");
    console.log(transcript);
    return { status: run.status, transcript, project: box.project };
  } finally {
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
