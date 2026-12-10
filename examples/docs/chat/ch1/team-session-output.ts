// The output the chat/index page shows for team-session.ts: the same session, keyless, in a new git
// repository with a fresh home directory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/team-session-output.ts
import { cleanEnv, sandbox } from "./chat-cli.ts";
import { main as session } from "./team-session.ts";

export async function main() {
  const box = sandbox({ git: true, files: { "README.md": "# Demo\n" } });
  try {
    return await session({ cwd: box.project, env: cleanEnv(box.home) });
  } finally {
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
