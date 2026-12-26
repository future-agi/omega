// SandboxKernelRulesInput: the input of deriveSandboxKernelRules, which LocalSandbox builds from its
// policy. writableRoots anchors more directories, kernelReadableProtectedPaths restores reads of a
// secret entry, and the git probe restores reads of secret files git already tracks.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { deriveSandboxKernelRules } from "@omega/core";

export async function main() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-rules-")));
  const root = join(base, "app");
  const cache = join(base, "cache");
  await mkdir(join(root, "creds"), { recursive: true });
  await writeFile(join(root, "creds", "ci.pub"), "ssh-ed25519 AAAA");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "creds/ci.pub"]); // tracked, so its contents are in .git
  const probes: string[] = [];
  try {
    const rules = deriveSandboxKernelRules({
      root,
      protectedPaths: [".ssh", "creds", ".env", join(cache, "tokens")],
      writableRoots: [cache], // (1)
      kernelReadableProtectedPaths: [".ssh", ".env"], // (2)
      gitConfine: (command, args) => { // (3)
        probes.push(`${basename(command, ".exe")} ${args.slice(args.indexOf("ls-files")).join(" ")}`);
        return { command, args };
      }
    });
    const show = (path: string) => relative(base, path) || ".";
    const readable = rules.readableSecrets.map((s) => `${show(s.path)} (${s.reason})`);
    console.log(`no move:  ${[...new Set(rules.anchoredPaths.map(show))].join(", ")}`);
    console.log(`readable: ${[...new Set(readable)].join(", ")}`);
    console.log(`probe:    ${probes.join("; ")}`);
    return { rules, probes, base, root };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
