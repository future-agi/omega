// Delegated work, merge-back options: the same fail-closed merge through an environment you write.
// This one keeps the canonical tree and the workspaces in maps, and its check refuses any file
// that still says TODO. Each call shows one way a merge is refused, or the one way it lands.
import { mergeBackForgedCode, type MergeBackEnvironment } from "@omega/core";

export function memoryEnvironment(canonical: Map<string, string>): MergeBackEnvironment {
  const workspaces = new Map<string, Map<string, string>>();
  return {
    prepareWorkspace: (artifactId) => {
      workspaces.set(artifactId, new Map(canonical)); // (1)
      return artifactId;
    },
    writeFile: (workspace, path, content) => void workspaces.get(workspace)?.set(path, content),
    run: (workspace) => {
      const files = [...(workspaces.get(workspace) ?? [])];
      const todo = files.find(([, text]) => text.includes("TODO"));
      return todo ? { ok: false, output: `TODO in ${todo[0]}` } : { ok: true, output: "clean" };
    },
    promote: (workspace, files) => files.map((file) => {
      canonical.set(file.path, workspaces.get(workspace)!.get(file.path)!);
      return file.path;
    }),
    cleanup: (workspace) => void workspaces.delete(workspace)
  };
}

export async function main() {
  const canonical = new Map([["src/price.js", "export const total = () => 0;\n"]]);
  const env = memoryEnvironment(canonical);
  const artifact = (id: string, content: string, verifyCommand = "no-todo") => ({
    id, sourceTeamId: "agent:coder-1", goalId: "discount", verifyCommand, claimedFitness: 0.6,
    files: [{ path: "src/price.js", content }]
  });
  const tries = [
    ["no verify command", () => mergeBackForgedCode(artifact("a", "v2\n", ""), env)],
    ["check fails", () => mergeBackForgedCode(artifact("b", "// TODO discount\n"), env)],
    ["below the bar", () => mergeBackForgedCode(artifact("c", "v2\n"), env,
      { minFitness: 0.8 })], // (2)
    ["gate off", () => mergeBackForgedCode(artifact("d", "v2\n", ""), env,
      { requireVerifyCommand: false })], // (3)
    ["passes", () => mergeBackForgedCode(artifact("e", "v3\n"), env)]
  ] as const;
  for (const [label, attempt] of tries) {
    const result = await attempt();
    const { merged, verifyPassed, reason } = result;
    console.log(`${label}: merged ${merged}, verified ${verifyPassed}; ${reason}`);
  }
  console.log(`canonical src/price.js: ${canonical.get("src/price.js")?.trim()}`);
  return { canonical };
}

if (process.argv[1] === import.meta.filename) await main();
