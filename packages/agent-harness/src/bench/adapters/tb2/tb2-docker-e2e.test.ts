import { describe, expect, it } from "vitest";
import { parseReward, tb2SandboxFor } from "./adapter.js";
import { dockerCp, dockerExec, dockerRemove, dockerRunDetached } from "./docker.js";

// Real-docker end-to-end for the plumbing (start → exec → sandbox → reward parse → teardown), gated
// so it never runs in the normal suite. It uses a small public image with bash + coreutils
// (debian:stable-slim) instead of the heavy TB2 images — the container-exec sandbox wraps commands
// in `bash -lc` (as every real TB2 image supports), so a bash-less image like busybox is not enough.
//   Run explicitly:  OMEGA_TB2_DOCKER=1 pnpm --filter @omega/agent-harness exec vitest run src/bench/adapters/tb2/tb2-docker-e2e.test.ts
const RUN = process.env["OMEGA_TB2_DOCKER"] === "1";
const E2E_IMAGE = "debian:stable-slim";

describe.skipIf(!RUN)("tb2 docker e2e (busybox)", () => {
  it("runs a container, execs into it via the sandbox, and reads a written reward", async () => {
    const name = `omega-tb2-e2e-${Date.now()}`;
    try {
      const run = await dockerRunDetached(name, E2E_IMAGE, 10 * 60_000);
      expect(run.exitCode).toBe(0);

      // The container-exec sandbox the CLI would install for a TB2 attempt.
      const sandbox = tb2SandboxFor({ taskId: "e2e", goal: "n/a", metadata: { tb2Container: name } }, "/tmp");
      await sandbox.writeFile("/logs/verifier/reward.txt", "1\n");
      const echoed = await sandbox.run({ command: "cat", args: ["/logs/verifier/reward.txt"], timeoutMs: 30_000 });
      expect(echoed.stdout.trim()).toBe("1");

      // And via the raw helpers the score() closure uses.
      const cat = await dockerExec(name, ["cat", "/logs/verifier/reward.txt"], 30_000);
      expect(parseReward(cat.stdout)).toMatchObject({ pass: true, grader: "tb2-reward-txt" });

      // Mirrors score()'s `docker cp <taskDir>/tests <container>:/tests`. /etc/hosts exists on both
      // macOS and Linux hosts (unlike /etc/hostname, which macOS lacks).
      const cp = await dockerCp("/etc/hosts", `${name}:/tmp/host-hosts`, 30_000);
      expect(cp.exitCode).toBe(0);
    } finally {
      await dockerRemove(name);
    }
  }, 12 * 60_000);
});
