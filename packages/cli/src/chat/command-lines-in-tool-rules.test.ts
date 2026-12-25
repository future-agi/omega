/** A `tools.deny` or `tools.ask` rule for a command holds for every command of a line; an allow rule and a chat without such a rule stay as they are. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commandsWrittenIn, type ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import {
  evaluateManagedToolPolicy,
  type ManagedToolPolicy,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";
import { createReadRootSandbox, type ReadRootSandbox } from "./read-root-sandbox.js";
import { commandsOfCall } from "./tool-rule-commands.js";

vi.setConfig({ testTimeout: 60_000 });

/** Each line starts `tool a`, or `tool` with other words. */
const LINES = [
  "tool a",
  "ls && tool a",
  "ls; tool a",
  "ls || tool a",
  "ls\ntool a",
  "ls | tool a",
  "tool a &",
  "(tool a)",
  "if true; then tool a; fi",
  "echo $(tool a)",
  "echo `tool a`",
  "cat <(tool a)",
  "env X=1 tool a",
  "timeout 5 tool a",
  "bash -c 'tool a'",
  'bash -c "ls; tool a $HOME"',
  "eval 'tool a'",
  "trap 'tool a' EXIT",
  "RUN=tool; $RUN a",
  "for run in ls tool; do $run a; done",
  "bash <<'E'\ntool a\nE",
  'bash <<< "tool a"',
  "$NOT_SET tool a",
  "to${NOT_SET}ol a",
  "tool$NOT_SET a",
  "${NOT_SET:-tool} a",
  "${HOME:+tool} a",
  "$(true) tool a",
  "true && env $NOT_SET tool a",
];
/** None of them starts it. */
const OTHER_LINES = [
  "ls && other a",
  "echo 'ls; tool a'",
  "echo tool a",
  "ls toolbox",
  "my-tool a",
  "echo $NOT_SET tool a",
  '"$NOT_SET" tool a',
  "$NOT_SET other a",
  "cd $NOT_SET && other a",
];
/** What of these holds a command is not certain. */
const UNREAD_LINES = [`bash -c "echo '$X"`, "echo $((1 + (2)\nls"];

let root: string;
let sandbox: ReadRootSandbox;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-tool-rules-")));
  sandbox = createReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

type Mode = "default" | "auto-edit" | "full-access";

/** What the chat's gate says of a call, in a trusted folder. `yes`: the answer to every card; undefined: nobody can answer. */
async function gate(
  rules: { readonly managed?: ManagedToolPolicy; readonly profile?: ManagedToolPolicy },
  call: { readonly toolName: string; readonly arguments: Record<string, unknown> },
  { mode = "default", yes }: { readonly mode?: Mode; readonly yes?: boolean } = {},
) {
  const file = path.join(root, rules.managed === undefined ? "none.json" : "managed.json");
  if (rules.managed !== undefined) writeFileSync(file, JSON.stringify({ tools: rules.managed }));
  setManagedSettingsSystemPathForTests(file);
  const cards: string[] = [];
  const io = {
    env: { HOME: root, PATH: process.env["PATH"] },
    ...(rules.profile === undefined
      ? {}
      : { getPermissionProfile: () => ({ name: "mine", tools: rules.profile }) }),
    ...(yes === undefined
      ? {}
      : {
          confirm: async (card: { readonly command: string }) => {
            cards.push(card.command);
            return yes;
          },
        }),
  };
  const none = (): readonly never[] => [];
  const approve = makeChatApproveTool(
    io as never,
    false,
    sandbox,
    true,
    none,
    undefined,
    undefined,
    () => mode,
    none,
    () => true,
  );
  const request = { id: "approval", callId: "call", reason: "test", ...call };
  const decision = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return { ...decision, cards };
}
const shell = (command: string) => ({ toolName: "shell", arguments: { command } });

describe("a tool rule about a command", () => {
  it.each(["default", "auto-edit", "full-access"] as const)(
    "that denies holds for every command of a line: %s",
    async (mode) => {
      for (const deny of [["shell:tool*"], ["terminal_exec:tool a*"], ["tool a*"]]) {
        for (const line of LINES) {
          const found = await gate({ managed: { deny } }, shell(line), { mode, yes: true });
          expect(found, line).toMatchObject({ approved: false, cards: [] });
          expect(found.reason, line).toContain(`denied by managed policy rule "${deny[0]}"`);
        }
        for (const line of OTHER_LINES) {
          const found = await gate({ managed: { deny } }, shell(line), { mode, yes: true });
          expect(found.approved, line).toBe(true);
        }
      }
    },
  );

  it.each(["default", "full-access"] as const)(
    "that asks holds for every command of a line: %s",
    async (mode) => {
      for (const line of LINES) {
        const rules = { managed: { ask: ["shell:tool*"] } };
        const yes = await gate(rules, shell(line), { mode, yes: true });
        expect([yes.approved, yes.cards.length], line).toEqual([true, 1]);
        const no = await gate(rules, shell(line), { mode, yes: false });
        expect([no.approved, no.cards.length], line).toEqual([false, 1]);
        expect((await gate(rules, shell(line), { mode })).approved, line).toBe(false);
      }
    },
  );

  it("holds in a permission profile", async () => {
    for (const line of LINES) {
      const denied = await gate({ profile: { deny: ["shell:tool*"] } }, shell(line), { yes: true });
      expect(denied, line).toMatchObject({
        approved: false,
        reason: 'Blocked by permission profile "mine"',
      });
      const asked = await gate({ profile: { ask: ["shell:tool*"] } }, shell(line), { yes: true });
      expect(asked.cards.length, line).toBe(1);
    }
  });

  it("holds for a program that is given its arguments one by one", async () => {
    const deny = ["shell:tool*"];
    for (const [command, args] of [
      ["bash", ["-c", "ls && tool a"]],
      ["env", ["tool", "a"]],
      ["tool", ["a"]],
    ] as const) {
      const call = { toolName: "terminal_exec", arguments: { command, args } };
      expect((await gate({ managed: { deny } }, call, { yes: true })).approved, command).toBe(
        false,
      );
    }
    const text = {
      toolName: "terminal_exec",
      arguments: { command: "echo", args: ["ls; tool a"] },
    };
    expect((await gate({ managed: { deny } }, text, { yes: true })).approved).toBe(true);
    const input = { toolName: "shell", arguments: { command: "bash", stdin: "tool a\n" } };
    expect((await gate({ managed: { deny } }, input, { yes: true })).approved).toBe(false);
  });

  it("holds with the variables that the command gets, not with those of Omega", async () => {
    vi.stubEnv("ONLY_HERE", "other");
    sandbox = createReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off", secretEnv: ["GIVEN"] },
      chatSecretEnv: { GIVEN: "tool" },
    });
    for (const line of [
      "$GIVEN a",
      "ls; ${GIVEN} a",
      "$ONLY_HERE tool a",
      "${ONLY_HERE:-tool} a",
    ]) {
      const found = await gate({ managed: { deny: ["shell:tool a*"] } }, shell(line), {
        yes: true,
      });
      expect(found.approved, line).toBe(false);
    }
    // What another tool than Omega's own gives to its commands is not known: any variable can be empty there.
    const read = await commandsOfCall(
      { toolName: "mcp__box__run", arguments: { command: "$GIVEN tool a" } },
      [{ deny: ["x"] }],
      sandbox,
    );
    expect(read?.commands).toContain("tool a");
    expect(read?.commands).not.toContain("tool tool a");
  });

  it("holds for a line that is not read to its end, when it names a command", async () => {
    for (const line of UNREAD_LINES) {
      const denied = await gate({ managed: { deny: ["shell:tool*"] } }, shell(line), { yes: true });
      expect(denied.approved, line).toBe(false);
      expect(denied.reason, line).toMatch(/read to its end.*Split it into shorter commands/);
      const mine = await gate({ profile: { deny: ["tool a*"] } }, shell(line), { yes: true });
      expect(mine.reason, line).toMatch(/profile "mine": .*Split it into shorter commands/);
      // Under managed settings nobody may say yes to such a line, with a rule that asks as without one.
      const asked = await gate({ managed: { ask: ["shell:tool*"] } }, shell(line), { yes: true });
      expect(asked, line).toMatchObject({ approved: false, cards: [] });
      for (const yes of [true, false]) {
        const mine = await gate({ profile: { ask: ["shell:tool*"] } }, shell(line), { yes });
        expect([mine.approved, mine.cards.length], line).toEqual([yes, 1]);
      }
      // A rule about another tool says nothing about a line.
      const read = commandsWrittenIn(line);
      expect(read.unread, line).toBe(true);
      for (const rule of ["web_fetch", "mcp__*", "file_write:my notes*"]) {
        for (const policy of [{ deny: [rule] }, { ask: [rule] }]) {
          const found = evaluateManagedToolPolicy(policy, "shell", line, line, read);
          expect(found.decision, `${rule} ${line}`).toBe("defer");
        }
      }
    }
  });
});

describe("other tool rules", () => {
  const decide = (policy: ManagedToolPolicy, line: string) =>
    evaluateManagedToolPolicy(policy, "shell", line, line, commandsWrittenIn(line)).decision;

  it("a pattern for a whole line works as before", () => {
    expect(decide({ deny: ["shell:*tool a*"] }, "ls && tool a")).toBe("deny");
    expect(decide({ deny: ["shell:ls && tool*"] }, "ls && tool a")).toBe("deny");
    expect(decide({ deny: ["shell:ls && tool*"] }, "ls; tool a")).toBe("defer");
    expect(decide({ deny: ["shell"] }, "ls")).toBe("deny");
  });

  it("a blank before the star names one program", () => {
    expect(decide({ deny: ["shell:rm*"] }, "make && rmdir build")).toBe("deny");
    expect(decide({ deny: ["shell:rm *"] }, "make && rmdir build")).toBe("defer");
    expect(decide({ deny: ["shell:rm *"] }, "make && rm build")).toBe("deny");
    expect(decide({ ask: ["shell:rm *"] }, "make && rm build")).toBe("ask");
  });

  it("an allow rule is compared with the whole line alone", () => {
    expect(decide({ allow: ["shell:ls"] }, "ls")).toBe("allow");
    expect(decide({ allow: ["shell:ls"] }, "ls && tool a")).toBe("defer");
    expect(decide({ allow: ["shell:tool*"] }, "ls && tool a")).toBe("defer");
  });

  it("an allow rule for one command lets no other command run", async () => {
    for (const line of ["npm install a && npm publish", "npm install a; git push"]) {
      for (const managed of [undefined, { allow: ["shell:npm install*"] }]) {
        const found = await gate(managed === undefined ? {} : { managed }, shell(line), {
          yes: false,
        });
        expect([found.approved, found.cards.length], line).toEqual([false, 1]);
      }
    }
  });

  it("a chat without a rule answers as before", async () => {
    for (const line of [...LINES.slice(0, 3), ...OTHER_LINES]) {
      expect((await gate({}, shell(line), { mode: "full-access" })).approved, line).toBe(true);
    }
  });
});
