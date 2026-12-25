/** A line with more levels than the check follows, in a sandbox whose policy names somebody who answers for its commands. */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSandboxCommandApprovalGate } from "./sandbox-command-approval-gate.js";
import { DockerSandbox, LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import type { OmegaWorkerCommandApproval } from "./worker-command-approval.js";

const nested = (levels: number, command = "ls > log.txt") =>
  `${"$(".repeat(levels)}${command}${")".repeat(levels)}`;
const line = (text: string) => ({ command: "bash", args: ["-c", text] });
const DEEP = nested(9);
const WAY_OUT = "save it as a script file and run that file";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-nested-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function approver(answer: boolean) {
  const asked: OmegaWorkerCommandApproval[] = [];
  const commandApprover = (approval: OmegaWorkerCommandApproval) => {
    asked.push(approval);
    return answer;
  };
  return { asked, commandApprover };
}
const local = (policy: Partial<LocalSandboxPolicy>) =>
  new LocalSandbox({ mode: "local", root, ...policy });
const ran = () => existsSync(path.join(root, "log.txt"));

const RULES: readonly (readonly [string, Partial<LocalSandboxPolicy>])[] = [
  ["a deny rule", { commandApproval: { deny: ["rm"] } }],
  ["a deny rule beside allow *", { commandApproval: { allow: ["*"], deny: ["rm"] } }],
  ["a require-approval rule", { commandApproval: { requireApprovalFor: ["rm"] } }],
  ["a risk limit", { commandApproval: { autoApproveMaxRisk: "moderate" } }],
  ["a denylist", { commandDenylist: ["rm"], commandApproval: {} }],
  ["a protected path", { antiLeak: { forbiddenPaths: ["secret"] }, commandApproval: {} }],
  ["a protected name", { antiLeak: { forbiddenNames: [".env"] }, commandApproval: {} }],
];

describe.each(RULES)("a line nested nine levels deep, with %s", (_name, policy) => {
  it("runs after one yes", async () => {
    const { asked, commandApprover } = approver(true);
    await local({ ...policy, commandApprover }).run(line(DEEP));
    expect(ran()).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.riskFactors).toContain("nested_too_deep");
  });

  it("does not run after a no", async () => {
    const { asked, commandApprover } = approver(false);
    await expect(local({ ...policy, commandApprover }).run(line(DEEP))).rejects.toThrow(
      "not approved",
    );
    expect(asked).toHaveLength(1);
    expect(ran()).toBe(false);
  });

  it("is put to somebody by an inspection, which asks nobody itself", async () => {
    const { asked, commandApprover } = approver(true);
    const inspection = await local({ ...policy, commandApprover }).inspectCommand(line(DEEP));
    expect(inspection.refusal).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("is refused where nobody answers, with what to do instead", async () => {
    await expect(local(policy).run(line(DEEP))).rejects.toThrow(/script file and run that file/i);
    expect(ran()).toBe(false);
  });
});

describe("a line whose programs could not be listed, under a limit that lets it pass", () => {
  const policy = {
    commandDenylist: ["rm"],
    commandApproval: { autoApproveMaxRisk: "critical" as const },
  };

  it("runs after a yes to the question about its programs, and not after a no", async () => {
    for (const answer of [false, true]) {
      const { asked, commandApprover } = approver(answer);
      const sandbox = local({ ...policy, commandApprover });
      expect((await sandbox.inspectCommand(line(nested(17)))).refusal).toBeUndefined();
      const error = await sandbox.run(line(nested(17))).then(
        () => undefined,
        (reason: unknown) => String(reason),
      );
      expect(asked).toHaveLength(1);
      expect(ran()).toBe(answer);
      if (!answer) expect(error).toContain("not approved");
    }
  });
});

describe("what the check sees of such a line", () => {
  it.each([
    [{ commandApproval: { deny: ["rm"] } }, `rm x; ${DEEP}`],
    [{ commandApproval: { deny: ["rm"] } }, `${DEEP}; rm x`],
    [{ commandApproval: { deny: ["rm"] } }, `$(rm x; ${DEEP})`],
    [{ commandDenylist: ["rm"], commandApproval: {} }, `rm x; ${DEEP}`],
    [{ commandDenylist: ["rm"], commandApproval: {} }, `${DEEP}; rm x`],
    [
      { antiLeak: { forbiddenPaths: ["secret"] }, commandApproval: {} },
      `cat ${"secret"}/key; ${DEEP}`,
    ],
  ] as [Partial<LocalSandboxPolicy>, string][])("%o holds %s", async (policy, text) => {
    const { commandApprover } = approver(true);
    await expect(local({ ...policy, commandApprover }).run(line(text))).rejects.toThrow();
    expect(ran()).toBe(false);
  });

  it("is refused without a question by a rule that names it", async () => {
    const { asked, commandApprover } = approver(true);
    const sandbox = local({ commandApproval: { deny: ["rm"] }, commandApprover });
    await expect(sandbox.run(line(`rm x; ${DEEP}`))).rejects.toThrow('matched deny rule "rm"');
    expect(asked).toEqual([]);
  });
});

describe("a sandbox that asks the run's gate", () => {
  const inGate = async (policy: Partial<LocalSandboxPolicy>) => {
    let asked = 0;
    const run = withSandboxCommandApprovalGate(
      async () => {
        asked += 1;
        return { approved: true };
      },
      () => local(policy).run(line(DEEP)),
    );
    const error = await run.then(
      () => undefined,
      (reason: unknown) => String(reason),
    );
    return { asked, error, ran: ran() };
  };

  it("runs the line after one yes, also with a denylist", async () => {
    const commandApproval = { ask: "approveTool" as const };
    expect(await inGate({ commandDenylist: ["rm"], commandApproval })).toEqual({
      asked: 1,
      error: undefined,
      ran: true,
    });
  });

  it("refuses it under a deny rule without a question, with what to do instead", async () => {
    const commandApproval = { ask: "approveTool" as const, deny: ["rm"] };
    const { asked, error, ran: hasRun } = await inGate({ commandApproval });
    expect({ asked, hasRun }).toEqual({ asked: 0, hasRun: false });
    expect(error?.toLowerCase()).toContain(WAY_OUT);
    expect(error).not.toContain("here-document");
  });
});

it("a denylist alone refuses the line and asks nobody", async () => {
  const { asked, commandApprover } = approver(true);
  const sandbox = local({ commandDenylist: ["rm"], commandApprover });
  await expect(sandbox.run(line(DEEP))).rejects.toThrow("nested too deeply");
  expect(asked).toEqual([]);
});

describe("a Docker sandbox", () => {
  const docker = (policy: object) =>
    new DockerSandbox({
      mode: "docker",
      image: "none",
      root,
      dockerExecutable: path.join(root, "no-docker"),
      ...policy,
    } as ConstructorParameters<typeof DockerSandbox>[0]);

  it.each(RULES)(
    "with %s: a yes brings the line to Docker, a no does not",
    async (_name, policy) => {
      for (const answer of [true, false]) {
        const { asked, commandApprover } = approver(answer);
        const sandbox = docker({ ...policy, commandApprover });
        const error = await sandbox.run(line(DEEP)).then(
          () => "",
          (reason: unknown) => String(reason),
        );
        expect(asked).toHaveLength(1);
        if (answer) expect(error).not.toMatch(/not approved|denied|too deeply/);
        else expect(error).toContain("not approved");
        expect((await sandbox.inspectCommand(line(DEEP))).refusal).toBeUndefined();
      }
    },
  );

  it.each(RULES)("with %s and nobody to ask: says what to do instead", async (_name, policy) => {
    const { refusal } = await docker(policy).inspectCommand(line(DEEP));
    expect(refusal?.toLowerCase()).toContain(WAY_OUT);
  });
});
