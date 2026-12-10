// SandboxPolicy.root: the file tools and a command's working directory resolve inside it, checked
// lexically and through symlinks.
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-root-"));
  const elsewhere = await mkdtemp(join(tmpdir(), "omega-elsewhere-"));
  await symlink(elsewhere, join(root, "shortcut")); // a link inside the root that points out of it
  const sandbox = new LocalSandbox({ mode: "local", root });
  const attempts: [string, () => Promise<unknown>][] = [
    ["write src/app.ts", () => sandbox.writeFile("src/app.ts", "export {};\n")],
    ["read /etc/hosts", () => sandbox.readFile("/etc/hosts")],
    ["write ../x.txt", () => sandbox.writeFile("../x.txt", "x")],
    ["write shortcut/x.txt", () => sandbox.writeFile("shortcut/x.txt", "x")],
    ["run ls in ..", () => sandbox.run({ command: "ls", cwd: ".." })],
    ["run ls in src", () => sandbox.run({ command: "ls", cwd: "src" })]
  ];
  const lines: string[] = [];
  try {
    for (const [label, attempt] of attempts) {
      lines.push(await attempt().then(
        () => `${label}: ok`,
        (error: Error) => `${label}: ${error.message}`
      ));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
