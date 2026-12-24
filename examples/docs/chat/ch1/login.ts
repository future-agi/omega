// The smallest setup the chat/setup-and-login page shows: store an Anthropic API key with
// `omega login`, list what is stored with `omega auth status`, run an explicit offline echo turn
// with `--backend echo`, and check the default model `omega chat` resolves from the saved login,
// all with no network call. A placeholder key stands in for yours. Prints the transcript with the
// home directory as `~` and the key's last characters masked. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/login.ts
import { statSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, mask, omega, records, sandbox } from "./chat-cli.ts";

export const PLACEHOLDER_KEY = "placeholder-anthropic-key";

export async function main() {
  const box = sandbox();
  const env = cleanEnv(box.home, { ANTHROPIC_API_KEY: PLACEHOLDER_KEY });
  const lines: string[] = [];
  const show = (text: string) => lines.push(mask(text, box).replace(/…[\w-]{4}\)/g, "…<last 4>)").trimEnd());
  try {
    const login = await omega(["login", "anthropic", "--api-key", "--key-stdin"], { cwd: box.project, env, input: PLACEHOLDER_KEY });
    show(`$ printf %s "$ANTHROPIC_API_KEY" | omega login anthropic --api-key --key-stdin\n${login.stdout}`);
    const mode = (statSync(join(box.home, ".omega", "connect.json")).mode & 0o777).toString(8);

    const [status, fallback, model] = await Promise.all([
      // PATH points at an empty directory so the `claude-code:` line does not depend on whether Claude Code
      // is installed on the machine that runs this (`omega auth status` itself needs nothing from PATH).
      omega(["auth", "status"], { cwd: box.project, env: cleanEnv(box.home, { PATH: join(box.home, "no-claude-code") }) }),
      omega(["chat", "--backend", "echo", "--json"], { cwd: box.project, env: cleanEnv(box.home), input: "hello\n" }),
      omega(["chat", "--no-tui"], { cwd: box.project, env: cleanEnv(box.home), input: "/model\n" })
    ]);
    show(`\n$ omega auth status\n${status.stdout}`);
    const reply = records(fallback.stdout).find((record) => record.turn === 1)?.content as string;
    show(`\n$ echo "hello" | omega chat --backend echo --json    # explicit offline turn\n${reply}`);
    const block = model.stdout.split("\n").filter((line) => /^\s{2,4}(model:|\w+\s*:)/.test(line));
    show(`\n$ echo "/model" | omega chat --no-tui    # the saved default /model block\n${block.join("\n")}`);

    for (const line of lines) console.log(line);
    return { lines, loginStatus: login.status, connectMode: mode, reply, statusText: status.stdout };
  } finally {
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
