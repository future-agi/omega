import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createBaselineBashTools,
  LocalSandbox,
  runAgent,
  type SandboxCommandInspection,
  type SandboxRunCommand,
  type ToolApprovalRequest,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWebApprovalHandler } from "../web-approval-gate.js";
import {
  inspectBeforeApproval,
  makeChatApproveTool,
  quickShellEscalation,
} from "./approval-gate.js";
import { scripted } from "./approval-sanitize-test-support.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { handleQuickShell } from "./input-workflow.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { createReadRootSandbox, LaneSandbox, type ReadRootSandbox } from "./read-root-sandbox.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { admitScheduleTrigger, checkMonitorTick } from "./schedule-monitor-admission.js";
import type { ChatConfirmRequest } from "./types.js";
import { startsWithoutQuestion } from "./unfinished-line.js";

vi.setConfig({ testTimeout: 60_000 });

/** A line the check does not read to its end, though the shell runs it in a moment. */
const LINE = `touch made; value=${"a".repeat(5_000)}; ${": $value; ".repeat(4_000)}`;
const TOO_LONG = "too long to check";
const CARD = { risk: "high", factor: "line_not_fully_checked", grants: [] };

let root: string;
let admin: string;
let sandbox: ReadRootSandbox;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-unfinished-line-"));
  admin = mkdtempSync(path.join(tmpdir(), "omega-unfinished-admin-"));
  setManagedSettingsSystemPathForTests(path.join(admin, "none.json"));
  sandbox = chatSandbox();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setManagedSettingsSystemPathForTests(undefined);
  for (const folder of [root, admin]) rmSync(folder, { recursive: true, force: true });
});

const chatSandbox = (): ReadRootSandbox =>
  createReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
const ran = (): boolean => existsSync(path.join(root, "made"));

function profile(deny: readonly string[], ask: readonly string[] = []): PermissionProfile {
  return { name: "team", description: "", source: "user", mode: "default", tools: { deny, ask } };
}

function manage(settings: Record<string, unknown>): void {
  const file = path.join(admin, "managed.json");
  writeFileSync(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
}

interface Gate {
  readonly sandbox?: LocalSandbox;
  /** What the person answers; undefined: nobody is there. */
  readonly answer: boolean | undefined;
  readonly mode?: ChatPermissionMode;
  readonly deny?: readonly string[];
  readonly ask?: readonly string[];
  /** A person is at the terminal, though this gate cannot ask them. */
  readonly outOfReach?: boolean;
}

function chatGate({
  answer,
  mode = "default",
  deny,
  ask,
  outOfReach,
  sandbox: used = sandbox,
}: Gate) {
  const cards: ChatConfirmRequest[] = [];
  const warnings: string[] = [];
  const io = {
    stderr: { write: (text: string) => warnings.push(text) > 0 },
    ...(outOfReach === true ? { operatorOutOfReach: true } : {}),
    ...(answer === undefined
      ? {}
      : {
          confirm: async (card: ChatConfirmRequest) => {
            cards.push(card);
            return answer;
          },
        }),
    ...(deny === undefined && ask === undefined
      ? {}
      : { getPermissionProfile: () => profile(deny ?? [], ask) }),
  };
  const none = (): readonly never[] => [];
  const approve = makeChatApproveTool(
    io,
    false,
    used,
    true,
    none,
    undefined,
    undefined,
    () => mode,
    none,
    () => true,
  );
  return { approve, cards, warnings };
}

function shell(command: string): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test",
  });
}

/** One turn of an agent whose model calls Omega's own shell tool with each line, then answers. */
async function turn(gate: Gate, lines: readonly string[] = [LINE]) {
  const { approve, cards, warnings } = chatGate(gate);
  const results: string[] = [];
  const run = await runAgent({ name: "lines", instructions: "Answer.", model: "fixture" }, "go", {
    providers: [
      scripted(
        lines.map((command, index) => ({
          id: `call-${index}`,
          name: "shell",
          arguments: { command },
        })),
      ),
    ],
    tools: createBaselineBashTools().filter((tool) => tool.name === "shell"),
    sandboxFactory: () => gate.sandbox ?? sandbox,
    approveTool: async (request) => {
      const decision = await approve(request);
      results.push(decision.approved ? "yes" : (decision.reason ?? ""));
      return decision;
    },
    approvalRequired: () => "asked",
  });
  return { cards, warnings, results, content: run.content };
}

describe("a line Omega could not check to its end, in the chat", () => {
  it.each(["default", "full-access"] as const)(
    "is asked about in %s mode, and runs after a yes",
    async (mode) => {
      const { cards, content } = await turn({ answer: true, mode });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject(CARD);
      expect(cards[0]?.command).toBe(LINE.trim());
      expect(cards[0]?.onApprovalScope).toBeUndefined();
      expect(ran()).toBe(true);
      expect(content).toBe("done");
    },
  );

  it.each(["default", "full-access"] as const)(
    "does not run after a no in %s mode, and the turn goes on",
    async (mode) => {
      const { cards, content } = await turn({ answer: false, mode });
      expect(cards).toHaveLength(1);
      expect(ran()).toBe(false);
      expect(content).toBe("done");
    },
  );

  it("is asked about again the next time", async () => {
    const { cards } = await turn({ answer: true }, [LINE, LINE]);
    expect(cards).toHaveLength(2);
  });

  it.each(["default", "full-access"] as const)(
    "is refused in %s mode when nobody can answer, and the answer says what to do",
    async (mode) => {
      const { results, content } = await turn({ answer: undefined, mode });
      expect(results).toHaveLength(1);
      expect(results[0]).toContain(TOO_LONG);
      expect(results[0]).toContain("Save it as a script file");
      expect(ran()).toBe(false);
      expect(content).toBe("done");
    },
  );

  it.each(["default", "full-access"] as const)(
    "is refused in %s mode, unasked, where a deny rule for commands is set",
    async (mode) => {
      const { cards, results } = await turn({ answer: true, mode, deny: ["shell:*deploy*"] });
      expect(cards).toEqual([]);
      expect(results[0]).toContain(TOO_LONG);
      expect(ran()).toBe(false);
    },
  );

  it.each(["default", "full-access"] as const)(
    "is refused in %s mode, unasked, under a managed policy",
    async (mode) => {
      manage({ tools: { ask: ["web_fetch"] } });
      const { cards, results } = await turn({ answer: true, mode });
      expect(cards).toEqual([]);
      expect(results[0]).toContain(TOO_LONG);
      expect(ran()).toBe(false);
    },
  );

  it("is still asked about when the profile only denies another tool", async () => {
    expect((await turn({ answer: true, deny: ["web_fetch"] })).cards).toHaveLength(1);
  });

  it("is asked about when the profile asks for every command", async () => {
    const { approve, cards } = chatGate({ answer: true });
    expect((await approve(shell(LINE))).approved).toBe(true);
    expect(cards[0]).toMatchObject(CARD);
  });

  it("is refused when a denied program or a protected path is found in it", async () => {
    for (const line of [`sudo id; ${LINE}`, `cat .omega/auth.json; ${LINE}`]) {
      const { cards } = await turn({ answer: true, mode: "full-access" }, [line]);
      expect(cards, line.slice(0, 20)).toEqual([]);
      expect(ran()).toBe(false);
    }
  });

  it("is asked about when a tool that is not Omega's own carries it", async () => {
    for (const mode of ["default", "full-access"] as const) {
      const foreign = {
        ...shell(LINE),
        toolName: "remote_shell" as ToolApprovalRequest["toolName"],
        tool: undefined,
        annotations: { risk: "high" },
      } as unknown as ToolApprovalRequest;
      const { approve, cards } = chatGate({ answer: true, mode });
      expect((await approve(foreign)).approved).toBe(true);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject(CARD);
      const ruled = chatGate({ answer: true, mode, deny: ["*deploy*"] });
      expect((await ruled.approve(foreign)).approved).toBe(false);
      expect(ruled.cards).toEqual([]);
    }
  });
});

/** `line` inside `levels` shells, each started by the one around it. */
function nested(line: string, levels: number): string {
  let text = line;
  for (let level = 0; level < levels; level += 1) {
    text = `bash -c ${text.replace(/[^\w/.]/gu, "\\$&")}`;
  }
  return text;
}
/** Lines with a part that is left unchecked while the rest is read: what the card says of it. */
const LEFT: ReadonlyArray<readonly [string, string, string]> = [
  ["levels", nested("touch made", 10), "nested too deeply"],
  [
    "values",
    "for x in {1..60}{1..60}{1..60}; do break; done; touch made",
    "too large to enumerate",
  ],
  [
    "combinations",
    `for x in {1..60}{1..60}; do :; done; for y in {1..60}{1..60}; do [[ $x == $y ]]; done; touch made`,
    "more values",
  ],
];
describe("a line with more levels, words or values than the check follows, in the chat", () => {
  it.each(["default", "full-access"] as const)(
    "is asked about in %s mode: the card says where the check stopped, and a yes is one run",
    async (mode) => {
      for (const [name, line, part] of LEFT) {
        const { cards } = await turn({ answer: true, mode }, [line, line]);
        expect(cards, name).toHaveLength(2);
        expect(cards[0], name).toMatchObject(CARD);
        expect(cards[0]?.detail, name).toContain("check stopped: ");
        expect(cards[0]?.detail, name).toContain(part);
        expect(ran(), name).toBe(true);
        rmSync(path.join(root, "made"));
      }
    },
    120_000,
  );
  it.each(["default", "full-access"] as const)(
    "is refused in %s mode with a deny rule for commands, and when nobody can answer a rule that asks",
    async (mode) => {
      for (const [name, line] of LEFT) {
        const nobody: Gate = {
          answer: undefined,
          ...(mode === "full-access" ? { ask: ["web_fetch"] } : {}),
        };
        for (const gate of [nobody, { answer: true, deny: ["shell:*deploy*"] }]) {
          const { cards, results, content } = await turn({ ...gate, mode }, [line]);
          expect(cards, name).toEqual([]);
          expect(results[0], name).toContain("Save it as a script file");
          expect(ran(), name).toBe(false);
          expect(content, name).toBe("done");
        }
      }
    },
    120_000,
  );
  describe("in full access, where nobody can answer", () => {
    const nobody: Gate = { answer: undefined, mode: "full-access" };
    /** The command the gate let through, as the tool then runs it. */
    const letThrough = async (by: LocalSandbox = sandbox): Promise<SandboxRunCommand> => {
      const inspect = vi.spyOn(by, "inspectCommand");
      const { approve, warnings } = chatGate({ ...nobody, sandbox: by });
      expect((await approve(shell(LEFT[0]![1]))).approved).toBe(true);
      expect(warnings).toHaveLength(1);
      const command = inspect.mock.calls[0]![0];
      inspect.mockRestore();
      return command;
    };
    it("runs, and one line on stderr says that a part was not checked", async () => {
      for (const [name, line, part] of LEFT) {
        const { results, warnings } = await turn(nobody, [line]);
        expect(results, name).toEqual(["yes"]);
        expect(ran(), name).toBe(true);
        expect(warnings, name).toHaveLength(1);
        expect(warnings[0], name).toMatch(
          /^omega chat: warning: .*not checked against the protected paths.*\n$/u,
        );
        expect(warnings[0], name).toContain(part);
        rmSync(path.join(root, "made"));
      }
    });
    it("is refused once a person, a project or a company set a rule or a path of their own", async () => {
      const line = LEFT[0]![1];
      const own = createReadRootSandbox({
        primaryRoot: root,
        policyOptions: { confineShell: "off", protectIgnoredPaths: true },
      });
      const gates: Gate[] = [
        { ...nobody, deny: ["web_fetch"] },
        { ...nobody, ask: ["web_fetch"] },
        { ...nobody, sandbox: own },
        { ...nobody, outOfReach: true },
      ];
      for (const gate of gates) {
        const { results, warnings } = await turn(gate, [line]);
        expect(results[0]).toContain("Save it as a script file");
        expect(warnings).toEqual([]);
        expect(ran()).toBe(false);
      }
      manage({ tools: { ask: ["web_fetch"] } });
      expect((await turn(nobody, [line])).results[0]).toContain("Save it as a script file");
      expect(ran()).toBe(false);
    });
    it("is asked about with an ask rule when a person is there", async () => {
      const { cards } = await turn({ answer: true, mode: "full-access", ask: ["web_fetch"] }, [
        LEFT[0]![1],
      ]);
      expect(cards).toHaveLength(1);
      expect(ran()).toBe(true);
    });
    it("is refused when the rest holds a denied program or a protected path", async () => {
      for (const [name, line] of LEFT) {
        for (const rest of ["sudo id", "cat .omega/auth.json"]) {
          const { warnings } = await turn(nobody, [`${line}; ${rest}`]);
          expect(warnings, name).toEqual([]);
          expect(ran(), name).toBe(false);
        }
      }
      // Two turns for each long line: about 15 seconds on Linux, about a minute on Windows.
    }, 180_000);
    it("is refused when the check stopped before the end of the line", async () => {
      const { results, warnings } = await turn(nobody);
      expect(results[0]).toContain(TOO_LONG);
      expect(warnings).toEqual([]);
      expect(ran()).toBe(false);
    });
    it("is refused when one of two readings of the line stopped before its end", async () => {
      const starts = async (words: string): Promise<boolean> => {
        const line = `value=${"a".repeat(5_000)}; for x in {1..60}{1..60}{1..60}; do break; done; : $'\\'' #'${words}`;
        const inspection = await sandbox.inspectCommand({ command: "dash", args: ["-c", line] });
        return startsWithoutQuestion(inspection, sandbox, undefined, {}) !== undefined;
      };
      expect(await starts("$value")).toBe(true);
      expect(await starts("$value ".repeat(4_000))).toBe(false);
    });
    it("is not started with a program in the rest that is asked about every time", () => {
      const inspection = (
        ...more: SandboxCommandInspection["unresolved"]
      ): SandboxCommandInspection => ({
        unresolved: [
          { factor: "line_not_fully_checked", detail: "refused" },
          { factor: "unresolvable_shell_construct", detail: "command lines nested too deeply" },
          ...more,
        ],
      });
      const starts = (of: SandboxCommandInspection): boolean =>
        startsWithoutQuestion(of, sandbox, undefined, {}) !== undefined;
      expect(starts(inspection())).toBe(true);
      expect(starts(inspection({ factor: "confined_file_delete", detail: "runs rm" }))).toBe(false);
    });

    it("does not start when a rule is added after the gate let it through", async () => {
      const command = await letThrough();
      manage({ tools: { deny: ["web_fetch"] } });
      await expect(sandbox.run(command)).rejects.toThrow("Save it as a script file");
      expect(ran()).toBe(false);
    });

    it("runs once for each time it passes the gate", async () => {
      const command = await letThrough();
      expect((await sandbox.run(command)).exitCode).toBe(0);
      await expect(sandbox.run(command)).rejects.toThrow("Save it as a script file");
    });

    it("runs in a background lane, whose gate and runs have a sandbox each", async () => {
      const asked = { lines: {}, ownPaths: false };
      const lane = (): LaneSandbox => new LaneSandbox(root, { confineShell: "off" }, asked);
      const command = await letThrough(lane());
      expect((await lane().run(command)).exitCode).toBe(0);
      expect(ran()).toBe(true);
      await expect(lane().run(command)).rejects.toThrow("Save it as a script file");
    });
  });

  it("keeps a deny rule for a command inside nine shells", async () => {
    const line = nested("npm run deploy", 9);
    for (const mode of ["default", "full-access"] as const) {
      const { cards, results } = await turn({ answer: true, mode, deny: ["shell:*deploy*"] }, [
        line,
      ]);
      expect(cards).toEqual([]);
      expect(results[0]).not.toBe("yes");
    }
  });
  it("says where the check stopped when typed after `!`", async () => {
    const cards: ChatConfirmRequest[] = [];
    await handleQuickShell({
      command: LEFT[0]![1],
      sandbox,
      io: {},
      json: false,
      escalation: quickShellEscalation,
      confirm: async (card) => {
        cards.push(card);
        return true;
      },
    });
    expect(cards[0]?.detail).toContain("nested too deeply");
    expect(ran()).toBe(true);
  });
});
describe("a long line that is checked whole, in the chat", () => {
  const names = Array.from({ length: 3_000 }, (_, index) => `name${index}`);
  it.each<[string, (list: readonly string[]) => string]>([
    [
      "a loop over 3,000 names",
      (list) => `for x in ${list.join(" ")}; do : "$x"; done; touch made`,
    ],
    ["a list of 3,000 names in braces", (list) => `: {${list.join(",")}}; touch made`],
  ])(
    "runs %s unasked in full access, and refuses it with a protected path in it",
    async (_name, line) => {
      const free = await turn({ answer: undefined, mode: "full-access" }, [line(names)]);
      expect(free.results).toEqual(["yes"]);
      expect(ran()).toBe(true);
      rmSync(path.join(root, "made"));
      const held = line([...names, ".omega/auth.json"]).replace(": ", "cat ");
      const { cards } = await turn({ answer: true, mode: "full-access" }, [held]);
      expect(cards).toEqual([]);
      expect(ran()).toBe(false);
    },
  );
});
describe("a line that is nested deeper than the check reads, in the chat", () => {
  const deep = `: ${"$(echo ".repeat(17)}1${")".repeat(17)}; touch made`;

  it.each(["default", "full-access"] as const)(
    "is asked about in %s mode, and refused where nobody can answer",
    async (mode) => {
      const alone = await turn({ answer: undefined, mode }, [deep]);
      expect(alone.results[0]).toContain("nested too deeply to check");
      expect(alone.results[0]).toContain("Save it as a script file");
      expect(ran()).toBe(false);
      const { cards } = await turn({ answer: true, mode }, [deep]);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject(CARD);
      expect(ran()).toBe(true);
    },
  );
});

describe("a line Omega could not check to its end, elsewhere", () => {
  it("is refused, unasked, in a sandbox that is not the chat's own", async () => {
    for (const mode of ["default", "full-access"] as const) {
      const other = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
      const { cards, results, content } = await turn({ answer: true, mode, sandbox: other });
      expect(cards).toEqual([]);
      if (mode === "default") expect(results[0]).toContain(TOO_LONG); // full access leaves it to the sandbox
      expect(ran()).toBe(false);
      expect(content).toBe("done");
    }
  });
  it("is asked about when typed after `!`, and refused where a deny rule is set", async () => {
    for (const [answer, deny, asked, runs] of [
      [false, undefined, 1, false],
      [true, ["shell:*deploy*"], 0, false],
      [true, undefined, 1, true],
    ] as const) {
      const cards: ChatConfirmRequest[] = [];
      let printed = "";
      await handleQuickShell({
        command: LINE.trim(),
        sandbox,
        io: {
          stdout: {
            write: (text: unknown) => {
              printed += String(text);
              return true;
            },
          },
          ...(deny === undefined ? {} : { getPermissionProfile: () => profile(deny) }),
        },
        json: false,
        escalation: quickShellEscalation,
        confirm: async (card) => {
          cards.push(card);
          return answer;
        },
      });
      expect(cards).toHaveLength(asked);
      if (asked === 1) expect(cards[0]).toMatchObject(CARD);
      else expect(printed).toContain(TOO_LONG);
      expect(ran()).toBe(runs);
    }
  });

  it("is refused by the web and by a monitor, which cannot ask", async () => {
    const web = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      inspect: (request) =>
        inspectBeforeApproval(
          new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
          request,
        ),
    });
    const decision = await web(shell(LINE));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain(TOO_LONG);
    const inspect = (command: SandboxRunCommand) => sandbox.inspectCommand(command);
    const confirm = vi.fn(async () => true);
    const check = { kind: "command", command: LINE } as const;
    await expect(
      admitScheduleTrigger({ kind: "monitor", check }, { inspect, confirm }, "operator"),
    ).rejects.toThrow(TOO_LONG);
    expect(confirm).not.toHaveBeenCalled();
    expect(await checkMonitorTick(check, inspect)).toMatchObject({ run: false });
  });
});

describe("the yes to a line that was not checked to its end", () => {
  /** What the gate asked the sandbox about; the tool then runs exactly this. */
  let shown: SandboxRunCommand;
  /** One yes, from a person who saw the card. */
  const sayYes = async (io: Pick<Gate, "deny"> = {}, more: Record<string, string> = {}) => {
    const inspect = vi.spyOn(sandbox, "inspectCommand");
    const { approve, cards } = chatGate({ answer: true, ...io });
    const request = shell(LINE);
    const decision = await approve({ ...request, arguments: { ...request.arguments, ...more } });
    expect(decision.approved).toBe(true);
    expect(cards).toHaveLength(1);
    shown = inspect.mock.calls[0]![0];
    inspect.mockRestore();
  };
  const refused = async (command: SandboxRunCommand, by = sandbox): Promise<void> => {
    await expect(by.run(command)).rejects.toThrow(TOO_LONG);
    expect(ran()).toBe(false);
  };

  it("is needed: an approval that asked nobody runs nothing", async () => {
    const run = await runAgent({ name: "lines", instructions: "Answer.", model: "fixture" }, "go", {
      providers: [scripted([{ id: "call-0", name: "shell", arguments: { command: LINE } }])],
      tools: createBaselineBashTools().filter((tool) => tool.name === "shell"),
      sandboxFactory: () => sandbox,
      approveTool: async () => ({ approved: true, reason: "a hook said yes" }),
      approvalRequired: () => "asked",
    });
    expect(ran()).toBe(false);
    expect(run.content).toBe("done");
  });
  it("covers one run", async () => {
    await sayYes();
    expect((await sandbox.run(shown)).exitCode).toBe(0);
    rmSync(path.join(root, "made"));
    await refused(shown);
  });
  it("covers one of two runs that start at the same moment", async () => {
    await sayYes();
    const runs = await Promise.allSettled([sandbox.run(shown), sandbox.run(shown)]);
    expect(runs.map((run) => run.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
  it("covers that line, folder and input only, and only that sandbox", async () => {
    mkdirSync(path.join(root, "sub"));
    await sayYes();
    await refused({ ...shown, args: ["-lc", `${LINE} :`] });
    await refused({ ...shown, stdin: "x" });
    await refused({ ...shown, cwd: "sub" });
    await refused(shown, chatSandbox());
    expect((await sandbox.run(shown)).exitCode).toBe(0);
  });
  it("is used up by a run that does not start", async () => {
    await sayYes();
    const start = vi
      .spyOn(
        sandbox as unknown as { resolveInsideRoot(folder: string): string },
        "resolveInsideRoot",
      )
      .mockImplementationOnce(() => {
        throw new Error("no such folder");
      });
    await expect(sandbox.run(shown)).rejects.toThrow("no such folder");
    start.mockRestore();
    await refused(shown);
  });
  it("does not count once a deny rule or a managed policy was added, and is then used up", async () => {
    const deny: string[] = [];
    await sayYes({ deny });
    deny.push("shell:*deploy*");
    await refused(shown);
    deny.length = 0;
    await refused(shown);
    await sayYes();
    manage({ tools: { ask: ["web_fetch"] } });
    await refused(shown);
    setManagedSettingsSystemPathForTests(path.join(admin, "none.json"));
    await refused(shown);
  });
  it("does not count once the saved profile denies commands, though the session holds an older copy", async () => {
    await sayYes({ deny: [] });
    vi.stubEnv("OMEGA_HOME", admin);
    writeFileSync(
      path.join(admin, "permission-profiles.json"),
      JSON.stringify({ profiles: { team: { mode: "default", tools: { deny: ["shell:*"] } } } }),
    );
    await refused(shown);
  });
  it("ends when it is not used for some minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await sayYes();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await refused(shown);
  });
  it("is made by the chat's two cards for a command and by nothing else", () => {
    const source = path.resolve(import.meta.dirname, "..");
    const makers = (readdirSync(source, { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) =>
        readFileSync(path.join(source, file), "utf8").includes("yesToUnfinishedLine"),
      )
      .map((file) => file.split(path.sep).join("/"));
    expect(makers.sort()).toEqual([
      "chat/approval-gate.ts",
      "chat/input-workflow.ts",
      "chat/unfinished-line.ts",
    ]);
  });
});
