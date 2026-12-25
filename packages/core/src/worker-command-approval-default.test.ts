/**
 * A line that no allow rule covers stays denied under a policy that denies by default, however deeply it is nested and
 * however large it is. A policy without that default asks about a line that was not read to its end.
 */
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const nested = (depth: number, command = "touch mark"): string =>
  "$(".repeat(depth) + command + ")".repeat(depth);
const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;
/** More text than one judgement reads. */
const LARGE = `${"env ".repeat(262_144)}true`;

describe("a policy that denies by default", () => {
  it.each([8, 9, 400])("denies an unlisted line nested %i levels deep", (depth) => {
    const line = nested(depth);
    expect(decide(line, { allow: ["npm test"] })).toBe("denied");
    expect(decide(line, { allow: [] })).toBe("denied");
    expect(decide(line, { defaultDecision: "denied" })).toBe("denied");
    expect(decide(line, { allow: ["npm test"], deny: ["rm"] })).toBe("denied");
    expect(decide(`npm test; ${line}`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(`cat <(${line})`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(nested(depth, "git push"), { allow: ["npm test"] })).toBe("denied");
  });

  it("denies an unlisted line that is too large to grade", () => {
    expect(decide(LARGE, { allow: ["npm test"] })).toBe("denied");
    expect(decide(LARGE, { defaultDecision: "denied" })).toBe("denied");
    expect(decide(`npm test; ${LARGE}`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(`npm test > out; ${LARGE}`, { allow: ["npm test", "env"] })).toBe("denied");
  }, 30_000);

  it("denies an unlisted line that changes a deployment", () => {
    for (const line of [
      "omega deploy",
      "pnpm omega deploy --yes",
      '"$tool" d?ploy --yes',
      `npm test; ${nested(3, "omega deploy")}`,
      nested(9, "omega deploy"),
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
    const usage = 'echo "Usage: tool [--file name] [command] [arguments]"';
    expect(decide(usage, { allow: ["npm test"] })).toBe("denied");
    expect(decide(usage, {})).toBe("allowed");
    expect(decide("omega deploy", { allow: ["omega *"] })).toBe("requires_approval");
    expect(decide("omega deploy; sudo ls", { allow: ["npm test"] })).toBe("requires_approval");
    const asks = { allow: ["npm test"], requireApprovalFor: ["omega deploy"] };
    expect(decide("omega deploy", asks)).toBe("requires_approval");
  });

  it("denies an unlisted line with an `rm` that only its options in full make recursive", () => {
    for (const line of [
      "aws s3 rm s3://bucket --recursive",
      "rm --recursive old",
      "rm old -r",
      `npm test; ${nested(3, "rm --recursive --force old")}`,
    ]) {
      expect(decide(line, { allow: ["npm test"] }), line).toBe("denied");
      expect(decide(line, { defaultDecision: "denied" }), line).toBe("denied");
      for (const policy of [
        {},
        { deny: ["ls"] },
        { defaultDecision: "requires_approval" },
        { allow: ["npm test"], requireApprovalFor: ["aws", "rm"] },
      ] as const)
        expect(decide(line, policy), line).toBe("requires_approval");
    }
    expect(decide("rm --recursive old", { allow: ["rm *"] })).toBe("requires_approval");
    expect(decide("rm -r old", { allow: ["npm test"] })).toBe("requires_approval");
    expect(decide("rm --recursive old; sudo ls", { allow: ["npm test"] })).toBe("requires_approval");
  });

  it("says that no allow rule matched", () => {
    const { reasons } = createOmegaWorkerCommandApproval({
      command: nested(9),
      policy: { allow: ["npm test"] },
    });
    expect(reasons).toContain("no allow rule matched; default denied");
    expect(reasons).toContain("risk factors: nested_too_deep");
  });

  it("asks where a part that was read is asked about", () => {
    const policy: OmegaWorkerCommandApprovalPolicy = { allow: ["npm test"] };
    expect(decide(`sudo ls; ${nested(400)}`, policy)).toBe("requires_approval");
    expect(decide(`git push; ${nested(400)}`, { ...policy, autoApproveMaxRisk: "low" })).toBe(
      "requires_approval",
    );
    expect(decide(`ls; ${nested(400)}`, { ...policy, requireApprovalFor: ["ls"] })).toBe(
      "requires_approval",
    );
  });

  it("asks where an allow rule may cover the line", () => {
    expect(decide(nested(400), { allow: ["*"] })).toBe("requires_approval");
    expect(decide(LARGE, { allow: ["*"] })).toBe("requires_approval");
    for (const rule of ["*", "**", "re:.*", "re:^.*$"])
      expect(decide(`npm test > out; ${LARGE}`, { allow: [rule] })).toBe("requires_approval");
    expect(decide(LARGE, { allow: ["env"] })).toBe("requires_approval");
    expect(decide(LARGE, { allow: [LARGE] })).toBe("requires_approval");
  }, 30_000);
});

it.each([9, 400])("a policy with only a deny rule asks about a line nested %i levels", (depth) => {
  expect(decide(nested(depth), { deny: ["rm"] })).toBe("requires_approval");
  expect(decide(nested(depth), { deny: ["touch"] })).toBe("denied");
  expect(decide(nested(depth), {})).toBe("requires_approval");
  expect(decide(nested(depth), { defaultDecision: "requires_approval" })).toBe("requires_approval");
});

describe.skipIf(process.platform === "win32")("a sandbox with that policy", () => {
  it.each([
    ["nested 8 levels", nested(8)],
    ["nested 9 levels", nested(9)],
    ["nested 400 levels", nested(400)],
    ["with a change of a deployment", "touch mark; omega deploy"],
    ["with a recursive removal in full", "touch mark; rm --recursive none"],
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

describe("the same policy where a program has more than one name", () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });

  it.each([
    ["win32", "git.exe push --force", "git push"],
    ["darwin", "MAKE all", "make all"],
  ] as const)("denies an unlisted line on %s by its names as written", (name, command, rule) => {
    Object.defineProperty(process, "platform", { value: name });
    const asks = { allow: ["npm test"], requireApprovalFor: [rule] };
    for (const depth of [0, 8, 9, 40, 400]) {
      const line = `npm test; ${nested(depth, command)}`;
      expect(decide(line, { allow: ["npm test"] }), `${depth} levels`).toBe("denied");
      expect(decide(line, { defaultDecision: "denied" }), `${depth} levels`).toBe("denied");
      expect(decide(line, asks), `${depth} levels`).toBe("denied");
    }
    expect(decide(`omega deploy; ${command}`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(nested(9, command), { deny: ["rm"] })).toBe("requires_approval");
    expect(decide(nested(3, "git push --force"), { allow: ["npm test"] })).toBe(
      "requires_approval",
    );
    expect(decide(nested(3, rule), asks)).toBe("requires_approval");
  });
});
