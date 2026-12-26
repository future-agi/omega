/**
 * A line that no allow rule covers stays denied under a policy that denies by default.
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
      '"$tool" d?ploy --yes',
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
    expect(decide("rm --recursive old; sudo ls", { allow: ["npm test"] })).toBe(
      "requires_approval",
    );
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

describe("a command behind an expansion with braces in it", () => {
  const lines = [
    "echo ${x:-{} # }; touch mark",
    "echo ${x:-{a} # }; touch mark",
    "echo ${x#{} # }; touch mark",
    "echo ${x:-{a,b} # }; touch mark",
    "echo ${x:-\\\\{} # }; touch mark",
    "echo ${x:-$${a} # }; touch mark",
    "echo ${x:-\\${a} # }; touch mark",
    "echo ${x:-{a} <<E\n}\ntouch mark",
  ];
  it.each(lines.flatMap((line) => [line, `zsh -c '${line}'`]))(
    "is judged by the rules in %j",
    async (line) => {
      const allow = ["echo *", "zsh *"];
      expect(decide(line, { allow })).toBe("denied");
      expect(decide(line, { deny: ["touch"] })).toBe("denied");
      expect(decide(line, { allow: ["*"], deny: ["touch"] })).toBe("denied");
      expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("requires_approval");
      expect(decide(line, { allow, requireApprovalFor: ["touch"] })).toBe("requires_approval");
      const sandbox = new LocalSandbox({
        mode: "local",
        root: tmpdir(),
        commandDenylist: ["touch"],
      });
      const { refusal } = await sandbox.inspectCommand({ command: "zsh", args: ["-c", line] });
      expect(refusal).toBeDefined();
    },
  );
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
    for (const depth of [0, 3, 7]) {
      const line = `npm test; ${nested(depth, command)}`;
      expect(decide(line, { allow: ["npm test"] }), `${depth} levels`).toBe("denied");
      expect(decide(line, { defaultDecision: "denied" }), `${depth} levels`).toBe("denied");
      expect(decide(line, asks), `${depth} levels`).toBe("denied");
    }
    expect(decide(`omega deploy; ${command}`, { allow: ["npm test"] })).toBe("denied");
    expect(decide(nested(3, "git push --force"), { allow: ["npm test"] })).toBe(
      "requires_approval",
    );
    expect(decide(nested(3, rule), asks)).toBe("requires_approval");
  });

  it("denies an unlisted line on win32 that deletes a file and changes a deployment", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    for (const line of ["del a.txt", "omega deploy; del a.txt", nested(7, "del a.txt")])
      expect(decide(line, { allow: ["npm test"] }), line).toBe("denied");
  });
});
