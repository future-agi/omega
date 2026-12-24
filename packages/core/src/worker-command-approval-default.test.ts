/**
 * A line that no allow rule covers stays denied under a policy that denies by default.
 */
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const nested = (depth: number, command = "touch mark"): string =>
  "$(".repeat(depth) + command + ")".repeat(depth);
const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

describe("a policy that denies by default", () => {
  it("denies an unlisted line with nested parts", () => {
    const line = nested(7);
    expect(decide(line, { allow: ["npm test"] })).toBe("denied");
    expect(decide(line, { allow: [] })).toBe("denied");
    expect(decide(line, { defaultDecision: "denied" })).toBe("denied");
    expect(decide(line, { allow: ["npm test"], deny: ["rm"] })).toBe("denied");
    expect(decide(`npm test; ${line}`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(`cat <(${line})`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(nested(7, "git push"), { allow: ["npm test"] })).toBe("denied");
  });

  it("denies an unlisted line that changes a deployment", () => {
    for (const line of [
      "omega deploy",
      "pnpm omega deploy --yes",
      'echo "Usage: tool [--file name] [command] [arguments]"',
      `npm test; ${nested(3, "omega deploy")}`,
    ]) {
      expect(decide(line, { allow: ["npm test"] }), line).toBe("denied");
      expect(decide(line, { defaultDecision: "denied" }), line).toBe("denied");
      for (const policy of [
        {},
        { deny: ["rm"] },
        { defaultDecision: "requires_approval" },
      ] as const)
        expect(decide(line, policy), line).toBe("requires_approval");
    }
    expect(decide("omega deploy", { allow: ["omega *"] })).toBe("requires_approval");
    expect(decide("omega deploy; sudo ls", { allow: ["npm test"] })).toBe("requires_approval");
    const asks = { allow: ["npm test"], requireApprovalFor: ["omega deploy"] };
    expect(decide("omega deploy", asks)).toBe("requires_approval");
  });

  it("says that no allow rule matched", () => {
    const { reasons } = createOmegaWorkerCommandApproval({
      command: nested(7),
      policy: { allow: ["npm test"] },
    });
    expect(reasons).toContain("no allow rule matched; default denied");
  });
});

describe.skipIf(process.platform === "win32")("a sandbox with that policy", () => {
  it.each([
    ["with nested parts", nested(7)],
    ["with a change of a deployment", "touch mark; omega deploy"],
  ])("does not ask about or run a line %s", async (_name, line) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-denied-default-")));
    let asked = 0;
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      commandApproval: { allow: ["npm test"] },
      commandApprover: async () => {
        asked += 1;
        return true;
      },
    });
    try {
      await expect(sandbox.run({ command: "bash", args: ["-c", line] })).rejects.toThrow(/denied/);
      expect(asked).toBe(0);
      expect(existsSync(path.join(root, "mark"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
