/**
 * A part of a line that is nested too deeply is not read. What stands behind that part is read all the same and is
 * judged by its rule, and the line is not allowed without a question.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

// Twenty levels take about half a second for each decision, and more on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const nest =
  (open: string, close: string) =>
  (depth: number, command: string): string =>
    open.repeat(depth) + command + close.repeat(depth);
const FORMS: readonly [string, (depth: number, command: string) => string][] = [
  ["default values", nest("${x:-$(", ")}")],
  ["quoted default values", nest('"${x:-$(', ')}"')],
  [
    "default values in one pair of quotes",
    (depth, command) => `"${nest("${x:-$(", ")}")(depth, command)}"`,
  ],
  ["sums", nest("$[ $(", ") ]")],
];
/** Around the limit of what is read, and well past it. */
const DEPTHS = [1, 7, 8, 9, 10, 12, 20];
const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

describe.each(FORMS)("%s", (_name, form) => {
  describe.each(DEPTHS)("nested %i levels", (depth) => {
    it.each(["; ", " && ", "\n"])("leave the command behind %j to its rule", (join) => {
      const line = `echo ${form(depth, "ls")}${join}git push`;
      expect(decide(line, { deny: ["git push"] })).toBe("denied");
      expect(decide(line, { allow: ["*"], deny: ["git push"] })).toBe("denied");
      expect(decide(line, { allow: ["echo *", "ls"] })).toBe("denied");
      expect(decide(line, { requireApprovalFor: ["git push"] })).toBe("requires_approval");
    });

    it("ask about a command inside them that is not read", () => {
      const line = `echo ${form(depth, "touch mark")}`;
      expect(decide(line, { deny: ["touch"] })).not.toBe("allowed");
      expect(decide(line, { allow: ["echo *"] })).not.toBe("allowed");
      expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("requires_approval");
    });

    it("leave the command behind them to the sandbox's denylist", async () => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-deep-parts-")));
      try {
        const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["touch"] });
        const { refusal } = await sandbox.inspectCommand({
          command: "bash",
          args: ["-c", `echo ${form(depth, "ls")}; touch mark`],
        });
        expect(refusal).toBeDefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe.each<[string, (depth: number) => string]>([
  ["default values", (depth) => nest("${x:-", "}")(depth, "a")],
  ["quoted default values", (depth) => nest('"${x:-', '}"')(depth, "a")],
  ["default values in one pair of quotes", (depth) => `"${nest("${x:-", "}")(depth, "a")}"`],
])("%s with no command in them", (_name, form) => {
  it.each([8, 9, 15, 16, 17, 20, 64, 400])(
    "leave the command behind them to its rule, %i levels",
    (depth) => {
      for (const join of ["; ", " && ", "\n"]) {
        const line = `echo ${form(depth)}${join}git push`;
        expect(decide(line, { deny: ["git push"] })).toBe("denied");
        expect(decide(line, { allow: ["*"], deny: ["git push"] })).toBe("denied");
        expect(decide(line, { allow: ["echo *"] })).toBe("denied");
        expect(decide(line, { requireApprovalFor: ["git push"] })).toBe("requires_approval");
      }
    },
  );
});

it("reads many deeply nested parts within a bounded time", () => {
  const line = `${`echo ${nest("${x:-$(", ")}")(12, "ls")}; `.repeat(20)}git push`;
  const start = performance.now();
  expect(decide(line, { deny: ["git push"] })).toBe("denied");
  expect(performance.now() - start).toBeLessThan(10_000);
});
