/**
 * Text for a running command: whatever keeps a command from running unasked keeps the same words from being typed into a shell that
 * runs already. The gate, the rules, the hooks and the sandbox are the chat's own.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createBaselineBashTools,
  createRunShellJobs,
  type JsonObject,
  RUN_SHELL_JOBS,
  type ToolApprovalRequest,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createReadRootSandbox, type ReadRootSandbox } from "./read-root-sandbox.js";
import { trustFolderAsItIs } from "./trusted-folder.test-helper.js";
import { typedInputOption, typesOnlyInto } from "./typed-input.js";

vi.setConfig({ testTimeout: 60_000 });
type Mode = "default" | "auto-edit" | "plan" | "full-access";
const COMMAND = "npm publish";
const tools = new Map(
  createBaselineBashTools({
    backgroundJobs: true,
    backgroundInput: true,
    allowNetwork: false,
    shellApproval: { mode: "always", reason: "asked" },
  }).map((tool) => [tool.name, tool]),
);
let base: string, root: string, env: NodeJS.ProcessEnv, sandbox: ReadRootSandbox;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-typed-")));
  root = path.join(base, "project");
  mkdirSync(path.join(root, ".omega"), { recursive: true });
  env = { HOME: base, OMEGA_HOME: path.join(base, ".omega"), PATH: process.env.PATH };
  vi.stubEnv("HOME", base);
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
  sandbox = createReadRootSandbox({
    primaryRoot: root,
    policyOptions: { env, confineShell: "auto" },
  });
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

interface Setting {
  readonly mode?: Mode;
  readonly isAnswered?: boolean;
  readonly answer?: boolean;
  readonly deny?: readonly string[];
  readonly ask?: readonly string[];
}
/** What the gate does with these calls, one after the other, and what each card showed. */
async function gate(
  calls: readonly { readonly toolName: string; readonly arguments: JsonObject }[],
  { mode = "default", isAnswered = true, answer = true, deny, ask }: Setting = {},
) {
  const cards: string[] = [];
  const profile = {
    name: "mine",
    source: "user",
    tools: { ...(deny && { deny }), ...(ask && { ask }) },
  };
  const io = {
    env,
    workspace: root,
    ...(isAnswered
      ? { confirm: async (card: { command: string }) => (cards.push(card.command), answer) }
      : {}),
    getPermissionProfile: () => (deny || ask ? profile : undefined),
    stdout: { write: () => true },
  };
  const approve = makeChatApproveTool(
    io as never,
    false,
    sandbox,
    true,
    () => [],
    undefined,
    undefined,
    () => mode,
    undefined,
    () => true,
  );
  const said: { readonly approved: boolean; readonly reason?: string | undefined }[] = [];
  for (const [index, one] of calls.entries())
    said.push(
      await approve({
        ...one,
        id: `a${index}`,
        callId: `c${index}`,
        annotations: tools.get(one.toolName)!.annotations!,
        reason: "test",
      } as unknown as ToolApprovalRequest),
    );
  return {
    cards,
    approved: said.map((one) => one.approved),
    reasons: said.map((one) => one.reason),
  };
}
const run = (command: string) => ({ toolName: "shell", arguments: { command } });
const type = (text: string) => ({
  toolName: "shell_input",
  arguments: { jobId: "job_000000000000", text },
});
const typed = [type(`${COMMAND}\n`)];
const inPieces = [type("npm pub"), type("lish\n")];

const company = (settings: object): void => {
  const file = path.join(base, "managed.json");
  writeFileSync(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
};
const hook = (matcher: string, event = "PreToolUse"): void => {
  writeFileSync(
    path.join(root, ".omega", "hooks.json"),
    JSON.stringify({ hooks: { [event]: [{ matcher, type: "command", command: "exit 2" }] } }),
  );
  trustFolderAsItIs({ workspaceRoot: root, env });
};

describe("what stops a command stops the same words typed into a shell", () => {
  it.each<[string, () => Setting | undefined, RegExp]>([
    [
      "a deny of the company",
      () => company({ tools: { deny: [`shell:${COMMAND}*`] } }) as undefined,
      /company's settings/u,
    ],
    [
      "an ask of the company",
      () => company({ tools: { ask: [`Bash(${COMMAND}:*)`] } }) as undefined,
      /company's settings/u,
    ],
    ["a deny for a line", () => ({ deny: [`shell:${COMMAND}*`] }), /profile "mine"/u],
    [
      "a deny in the form of another tool",
      () => ({ deny: [`Bash(${COMMAND}:*)`] }),
      /profile "mine"/u,
    ],
    ["a deny of a file", () => ({ deny: ["Read(secrets/key)"] }), /profile "mine"/u],
    ["a deny of the shell", () => ({ deny: ["terminal_exec"] }), /profile "mine"/u],
    ["a hook on shell", () => hook("shell") as undefined, /a hook checks each command/u],
    ["a hook on everything", () => hook("*") as undefined, /a hook checks each command/u],
    [
      "a hook on terminal_exec",
      () => hook("terminal_exec") as undefined,
      /a hook checks each command/u,
    ],
  ])("%s", async (_name, set, words) => {
    const setting = set() ?? {};
    for (const mode of ["default", "auto-edit", "full-access"] as const)
      for (const calls of [typed, inPieces]) {
        const { approved, cards, reasons } = await gate(calls, { ...setting, mode });
        expect([mode, approved, cards]).toEqual([mode, calls.map(() => false), []]);
        for (const reason of reasons) expect(reason).toMatch(words);
      }
  });

  it("is asked about each time at every level, also in pieces and after a yes, where the command is asked about", async () => {
    expect((await gate([run(COMMAND)])).cards).toHaveLength(1);
    for (const mode of ["default", "auto-edit", "full-access"] as const) {
      expect(await gate([...typed, ...typed], { mode })).toMatchObject({
        approved: [true, true],
        cards: { length: 2 },
      });
      expect(await gate(inPieces, { mode, answer: false })).toMatchObject({
        approved: [false, false],
        cards: { length: 2 },
      });
    }
    expect(await gate(typed, { ask: [`shell:${COMMAND}*`] })).toMatchObject({
      cards: { length: 1 },
    });
  });

  it("is refused in plan mode, and where nobody can answer", async () => {
    expect(await gate(typed, { mode: "plan" })).toMatchObject({ approved: [false], cards: [] });
    for (const mode of ["default", "full-access"] as const) {
      const { approved, reasons } = await gate(typed, { mode, isAnswered: false });
      expect(approved).toEqual([false]);
      expect(reasons[0]).toMatch(/nobody can be asked/u);
    }
  });

  it("is not kept away by a rule for another tool or a hook that looks at something else", async () => {
    hook("web_fetch");
    expect((await gate(typed, { deny: ["web_search"] })).approved).toEqual([true]);
  });

  it("the card shows the text, and keys as signs", async () => {
    const { cards } = await gate([type(`${COMMAND}\n`), type("\u0003\u001b[2Jrm x\n")]);
    expect(cards[0]).toContain(COMMAND);
    expect(cards[1]).toContain("rm x");
    expect(cards.join("")).not.toMatch(/[\u0003\u001b]/u);
  });
});

const isConfined =
  process.platform !== "win32" &&
  createReadRootSandbox({
    primaryRoot: tmpdir(),
    policyOptions: { confineShell: "auto" },
  }).describeConfinement().shell.writeConfinement === "enforced";

describe.runIf(isConfined)("a command that takes input, in the sandbox of the chat", () => {
  const jobs = createRunShellJobs({ persistent: true });
  afterEach(async () => {
    for (const { jobId } of jobs.list()) await jobs.stop(jobId);
  });
  const call = async (name: string, input: JsonObject, table: unknown = jobs) =>
    (await typesOnlyInto(tools.get(name)!, jobs).execute(input, {
      sandbox,
      [RUN_SHELL_JOBS]: table,
    } as unknown as ToolExecutionContext)) as JsonObject;

  it.each([
    ["a pipe", { stdin: "" }],
    ["a terminal", { tty: true }],
  ])(
    "has the variables of a plain command, and hides the chat's secrets, in %s",
    async (_name, how) => {
      sandbox.setChatSecret("DEPLOY_TOKEN", "fixture-deploy-secret");
      const names = "env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | sort | tr '\\n' ' '";
      const plain = String((await call("shell", { command: names }))["stdout"])
        .trim()
        .split(" ");
      const command = `${names}; echo; read n; echo "\${DEPLOY_TOKEN:0:9}"; echo "$DEPLOY_TOKEN $n"`;
      const started = await call("shell", { command, background: true, ...how });
      const own = String(started["stdout"]).trim().split(" ");
      // `script` and the terminal set these; nothing that a plain command does not get may come through.
      expect(
        own.filter(
          (name) => !plain.includes(name) && !["TERM", "SHELL", "COLUMNS", "LINES"].includes(name),
        ),
      ).toEqual([]);
      expect(own).toContain("DEPLOY_TOKEN");
      const said = await call("shell_input", { jobId: started["jobId"]!, text: "end\n" });
      expect(String(said["stdout"])).toContain("[redacted] end");
      expect(JSON.stringify([started, said])).not.toContain("fixture-deploy-secret");
    },
  );

  it("cannot write outside the folder", async () => {
    const started = await call("shell", { command: "bash", background: true, stdin: "" });
    const said = await call("shell_input", {
      jobId: started["jobId"]!,
      text: `echo x > '${path.join(base, "outside")}' || echo no; echo y > inside && echo yes\n`,
    });
    expect(String(said["stdout"])).toBe("no\nyes\n");
  });

  it("is only for the chat itself: a helper with a table of its own starts none and types into none", async () => {
    const started = await call("shell", { command: "cat", background: true, stdin: "" });
    const own = createRunShellJobs({ persistent: true });
    for (const how of [{ stdin: "" }, { tty: true }])
      await expect(
        call("shell", { command: "cat", background: true, ...how }, own),
      ).rejects.toThrow(/Only the chat itself/u);
    await expect(
      call("shell_input", { jobId: started["jobId"]!, text: "x\n" }, own),
    ).rejects.toThrow(/Only the chat itself/u);
    expect(await call("shell", { command: "cat", stdin: "given" }, own)).toMatchObject({
      stdout: "given",
    });
    expect(own.list()).toEqual([]);
  });
});
it.runIf(process.platform === "linux")("the tests above ran: this system confines a shell", () => {
  expect(isConfined).toBe(true);
});

describe("typedInputOption", () => {
  it("names the typed line that the turn holds, also in a text part", () => {
    expect(typedInputOption("Known facts:\n- x\n\nwhat do I drive?", "what do I drive?")).toEqual({
      typedInput: "what do I drive?",
    });
    expect(typedInputOption([{ type: "text", text: "facts\n\nhello" }], "hello")).toEqual({
      typedInput: "hello",
    });
  });

  it("names nothing when nothing was typed, or the turn asks with words of its own", () => {
    expect(typedInputOption("facts", "  ")).toEqual({});
    expect(typedInputOption("Your last reply was rejected: ...", "what do I drive?")).toEqual({});
  });
});
