// SandboxAntiLeakPolicy.forbiddenPaths and readOnlyPaths: paths the file tools and commands may
// never touch, and paths they may read but never write.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-antileak-"));
  await writeFile(join(root, ".env"), "TOKEN=example\n");
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "tests/grade.sh"), "exit 0\n");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: [".env"], // (1)
      readOnlyPaths: ["tests"] // (2)
    }
  });
  const attempts: [string, () => Promise<unknown>][] = [
    ["readFile .env", () => sandbox.readFile(".env")],
    ["listFiles .env", () => sandbox.listFiles(".env")],
    ["run cat .env", () => sandbox.run({ command: "cat", args: [".env"] })],
    ["readFile tests/grade.sh", () => sandbox.readFile("tests/grade.sh")],
    ["writeFile tests/grade.sh", () => sandbox.writeFile("tests/grade.sh", "exit 1\n")],
    ["deleteFile tests/grade.sh", () => sandbox.deleteFile("tests/grade.sh")],
    ["run sh tests/grade.sh", () => sandbox.run({ command: "sh", args: ["tests/grade.sh"] })],
    ["run ls in tests/", () => sandbox.run({ command: "ls", cwd: "tests" })]
  ];
  const lines: string[] = [];
  try {
    for (const [label, attempt] of attempts) {
      lines.push(await attempt().then(
        () => `${label.padEnd(26)} ok`,
        (error: Error) => `${label.padEnd(26)} ${error.message}`
      ));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
