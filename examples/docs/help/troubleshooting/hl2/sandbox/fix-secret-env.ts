// Fix for "Sandbox anti-leak policy forbids read of protected path": keep the file protected, and
// pass the one value a command needs through secretEnv instead.
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    secretEnv: ["API_TOKEN"], // (1)
    antiLeak: { forbiddenPaths: [".env"] } // (2)
  });
  const check = 'test -n "$API_TOKEN" && echo "API_TOKEN is set"';
  const result = await sandbox.run({ command: "bash", args: ["-c", check] });
  return result.stdout.trim();
}
