// What a missing or wrong credential looks like, shown under "How it behaves under failure" on
// chat/setup-and-login: a chat on a backend with no credential opens in setup mode and holds the
// message back; `omega login` refuses an unknown vendor and lists the ones it knows, and refuses a
// key prompt it cannot show. Offline; nothing is written. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/setup-failures.ts
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, mask, omega, sandbox } from "./chat-cli.ts";

export async function main() {
  const box = sandbox();
  const env = cleanEnv(box.home);
  const lines: string[] = [];
  const show = (command: string, run: { status: number | null; stdout: string; stderr: string }) =>
    lines.push(`$ ${command}`, mask(`${run.stdout}${run.stderr}`, box).trimEnd(), `(exit ${run.status})`, "");
  try {
    show('echo "hello" | omega chat --backend openai --no-tui    # after the banner', await omega(["chat", "--backend", "openai", "--no-tui"], { cwd: box.project, env, input: "hello\n" }));
    // The banner is the same as any launch; keep the part after it.
    const chatOut = lines[1]!.split("\n");
    lines[1] = chatOut.slice(chatOut.findIndex((line) => line.includes("can't chat yet"))).join("\n");
    show("omega login nosuch --api-key --key placeholder", await omega(["login", "nosuch", "--api-key", "--key", "placeholder"], { cwd: box.project, env }));
    show("omega login groq --api-key < /dev/null    # no terminal to type the key into", await omega(["login", "groq", "--api-key"], { cwd: box.project, env }));
    const homeEntries = readdirSync(box.home);
    const credentialsWritten = existsSync(join(box.home, ".omega", "connect.json"));
    for (const line of lines.slice(0, -1)) console.log(line);
    return { lines: lines.slice(0, -1), homeEntries, credentialsWritten };
  } finally {
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
