// Which kernel rule each protected path and denied program becomes while the shell is confined.
// classifyProtectedPath and deriveSandboxKernelRules are what LocalSandbox itself calls, so this
// prints the plan without running anything.
import { relative } from "node:path";
import { classifyProtectedPath, deriveSandboxKernelRules } from "@omega/core";

export async function main(root = "/work/app") {
  const forbiddenPaths = [".ssh", "creds", ".env", "apps/web/.env", "secrets", ".git", ".omega"];
  const commandDenylist = ["rm", "dd", "sudo", "shutdown", "mkfs*"];
  const lines: string[] = [];
  for (const entry of forbiddenPaths) {
    lines.push(`${entry.padEnd(14)} ${classifyProtectedPath(entry, root)}`); // (1)
  }
  const rules = deriveSandboxKernelRules({
    root,
    protectedPaths: forbiddenPaths,
    commandDenylist,
    skipTrackedSecretProbe: true // (2)
  });
  const names = (paths: readonly string[]) =>
    [...new Set(paths.map((p) => relative(root, p) || "(the root)"))].join(", ");
  lines.push(`no read or write: ${names(rules.secretPaths)}`);
  lines.push(`no write:         ${names([...rules.toolchainConfigPaths, ...rules.statePaths])}`);
  lines.push(`no move:          ${names(rules.anchoredPaths)}`);
  lines.push(`no exec:          ${rules.execDeniedPrograms.join(", ")}`);
  lines.push(`text guard only:  ${rules.textGuardOnlyPrograms.map((p) => p.program).join(", ")}`);
  for (const line of lines) console.log(line);
  return { lines, rules };
}

if (process.argv[1] === import.meta.filename) await main();
