// The execute port the verification examples share: it runs a check a verifier model wrote by
// saving it as a file in the sandbox, making it executable and running the file, so the script's
// own shebang picks the interpreter (bash, python3, node, ...), as the gate's contract requires.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, type ExecutePort } from "@omega/core";

export function sandboxExecute(sandbox: LocalSandbox): ExecutePort {
  let n = 0;
  return async (script, opts) => {
    const file = `.checks/check-${++n}`; // (1)
    await sandbox.writeFile(file, script);
    await sandbox.run({ command: "chmod", args: ["+x", file] });
    const timeoutMs = opts?.timeoutMs ?? 20_000;
    const ran = await sandbox.run({ command: `./${file}`, timeoutMs }); // (2)
    const { exitCode, stdout, stderr, timedOut } = ran;
    return { exitCode, stdout, stderr, timedOut };
  };
}

export async function main() {
  const sandbox = new LocalSandbox({ mode: "local", root: mkdtempSync(join(tmpdir(), "port-")) });
  const execute = sandboxExecute(sandbox);
  const bash = await execute("#!/usr/bin/env bash\necho REALITY_VERDICT: PASS\n");
  const node = await execute("#!/usr/bin/env node\nconsole.log('REALITY_VERDICT: FAIL: node')\n");
  const slow = await execute("#!/usr/bin/env bash\nsleep 5\necho REALITY_VERDICT: PASS\n", {
    timeoutMs: 200
  });
  const lines = [
    `bash:  exit ${bash.exitCode}, ${bash.stdout.trim()}`,
    `node:  exit ${node.exitCode}, ${node.stdout.trim()}`,
    `slow:  timed out ${slow.timedOut}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
