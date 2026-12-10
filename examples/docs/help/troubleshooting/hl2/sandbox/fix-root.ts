// Fix for "Sandbox path escapes root": root the sandbox at the directory the agent works in, and
// use paths relative to that root. A path that leads out, directly or through a symlink, stays refused.
import { LocalSandbox } from "@omega/core";

export async function main(projectDir: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root: projectDir, // (1)
    inheritEnv: false
  });
  await sandbox.writeFile("notes/todo.md", "- ship the docs\n"); // (2)
  return sandbox.readFile("notes/todo.md");
}
