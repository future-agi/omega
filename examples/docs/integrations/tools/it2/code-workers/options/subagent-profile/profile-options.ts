// The options of createOmegaCodeWorkerAdapterSubagentProfile: each one overrides, for this profile
// only, a value the manifest otherwise supplies.
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile
} from "@omega/code-worker-adapter";

export async function main() {
  const manifest = createOmegaCodeWorkerAdapterManifest({
    adapterId: "typo-fixer",
    name: "Typo fixer",
    command: "my-coding-cli",
    args: ["run"],
    taskArgFlag: "--prompt",
    cwd: "app",
    timeoutMs: 60_000
  });
  const fromManifest = createOmegaCodeWorkerAdapterSubagentProfile(manifest);
  const overridden = createOmegaCodeWorkerAdapterSubagentProfile(manifest, {
    profileId: "typo-fixer-fast", // (1)
    profileName: "Typo fixer (fast)",
    taskDelivery: "args", // (2)
    task: "Fix the typo in README.md",
    args: ["--quiet"], // (3)
    cwd: "docs",
    env: { CI: "1" },
    timeoutMs: 5_000
  });

  const lines: string[] = [];
  for (const [label, profile] of Object.entries({ fromManifest, overridden })) {
    lines.push(
      `${label}: ${profile.id} "${profile.name}", runtime ${profile.runtime}`,
      `  ${profile.command} ${(profile.args ?? []).join(" ")}`,
      `  cwd ${profile.cwd}, timeout ${profile.timeoutMs} ms, ` +
        `env ${JSON.stringify(profile.env ?? {})}`
    );
  }
  for (const line of lines) console.log(line);
  return { fromManifest, overridden, lines };
}

if (process.argv[1] === import.meta.filename) await main();
