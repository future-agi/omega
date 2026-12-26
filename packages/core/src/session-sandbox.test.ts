// A supervised subagent session outlives the turn that started it, in a sandbox of its own: as strict as the turn's, and gone
// with everything it left when the session ends or the process does. Real programs, counted by a marker in their arguments.
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agent,
  createOmega,
  createShellSubagentProfile,
  createSubagentSessionTools,
  InMemoryTraceSink,
  LocalSandbox,
  SubagentSupervisor,
  type AgentSpec,
  type LocalSandboxPolicy,
  type OmegaAppOptions,
  type Sandbox,
  type SubagentSessionRecord,
  type ToolDefinition,
} from "./index.js";
import { endSessionSandbox, noteRunSandbox, sandboxForSession } from "./shell-background-jobs.js";
import { functionModel } from "./testing.js";

const posix = process.platform !== "win32";
let root = "";
let marker = "";
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-session-sandbox-"));
  marker = `omega-helper-${path.basename(root)}`;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The programs that carry this test's marker, the ones looking for it left out. */
function programs(): string[] {
  const listed = spawnSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout;
  return listed.split("\n").filter((line) => line.includes(marker) && !/\bps\b/.test(line));
}
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(
  look: () => boolean | Promise<boolean>,
  what: string,
  ms = 10_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await look())) {
    if (Date.now() > end) throw new Error(`Not in ${ms} ms: ${what}`);
    await nap(50);
  }
}

/** A turn that starts one helper (`script`, run by node) and ends after `turnMs`. */
async function turn(
  script: string,
  options: {
    readonly sandbox?: Partial<Extract<AgentSpec["sandbox"], { readonly mode: "local" }>>;
    readonly turnMs?: number;
    readonly tools?: (tools: ToolDefinition[]) => ToolDefinition[];
    readonly app?: Partial<OmegaAppOptions>;
  } = {},
) {
  const trace = new InMemoryTraceSink();
  const supervisor = new SubagentSupervisor();
  const helper = createShellSubagentProfile({
    id: "helper",
    name: "Helper",
    command: process.execPath,
    args: ["-e", script, marker],
  });
  const tools = createSubagentSessionTools({
    supervisor,
    trace,
    profiles: [helper],
    approval: "never",
  });
  let calls = 0;
  const model = functionModel({
    id: "scripted",
    respond: async () => {
      calls += 1;
      if (calls === 1)
        return {
          content: "",
          toolCalls: [
            {
              id: "c1",
              name: "subagent_session_start",
              arguments: { task: "Work.", profileId: "helper" },
            },
          ],
        };
      await nap(options.turnMs ?? 1200);
      return { content: "Started." };
    },
  });
  const lead = agent({
    id: "lead",
    name: "Lead",
    instructions: "Hand on.",
    model: "scripted",
    memory: false,
    sandbox: { mode: "local", root, ...options.sandbox },
    tools: options.tools?.(tools) ?? tools,
  });
  const app = createOmega({ agents: [lead], providers: [model], trace, ...options.app });
  const output = await app.run("lead", { input: "go" });
  const session = async (): Promise<SubagentSessionRecord> => (await supervisor.list())[0]!;
  return { output, supervisor, session, trace, app };
}

const WORKS = (ms: number, then = "") =>
  `setTimeout(() => { ${then} console.log("reviewed"); }, ${ms}); /* works longer than its turn */`;
/** Leaves two programs: one in its process group, one in a session of its own. */
const LEAVES = `
  const { spawn } = require("node:child_process");
  spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", process.argv[1]], { stdio: "ignore" }).unref();
  spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", process.argv[1]], { stdio: "ignore", detached: true }).unref();`;

describe("a session that works longer than its turn", () => {
  it("goes on after the turn and ends with its own result", async () => {
    const { output, supervisor, session } = await turn(WORKS(3000));
    expect(output.content).toBe("Started.");
    expect((await session()).status).toBe("running");
    if (posix) expect(programs()).toHaveLength(1);
    const ended = await supervisor.wait((await session()).id);
    expect(ended).toMatchObject({ status: "succeeded", result: { exitCode: 0 } });
    expect(ended.result!.stdout).toContain("reviewed");
    if (posix) expect(programs()).toEqual([]);
  }, 20_000);

  it("keeps its temp directory after the turn", async () => {
    const write = `const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), file = path.join(os.tmpdir(), "note"); fs.writeFileSync(file, "kept");`;
    const { supervisor, session } = await turn(
      `${write} setTimeout(() => console.log(fs.readFileSync(file, "utf8")), 2500);`,
    );
    const ended = await supervisor.wait((await session()).id);
    expect(ended.result?.stdout).toContain("kept");
  }, 20_000);

  it("does not keep what the turn's own commands left running", async () => {
    if (!posix) return;
    const shell: ToolDefinition = {
      name: "leave",
      description: "Leaves a program running.",
      inputSchema: { type: "object", properties: {} },
      annotations: { risk: "low", approval: { mode: "never" } },
      execute: async (_given, context) => {
        await context.sandbox.run({
          command: process.execPath,
          args: ["-e", LEAVES, `${marker}-turn`],
        });
        return { left: programs().filter((line) => line.includes(`${marker}-turn`)).length };
      },
    };
    const both = functionModel({
      id: "scripted",
      respond: (request) =>
        request.messages.some((message) => message.role === "tool")
          ? { content: "Started." }
          : {
              content: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "subagent_session_start",
                  arguments: { task: "Work.", profileId: "helper" },
                },
                { id: "c2", name: "leave", arguments: {} },
              ],
            },
    });
    const { output, supervisor, session } = await turn(WORKS(3000), {
      tools: (tools) => [...tools, shell],
      app: { providers: [both] },
    });
    expect(output.toolResults.find((result) => result.name === "leave")?.content).toEqual({
      left: 2,
    });
    expect(programs().filter((line) => line.includes(`${marker}-turn`))).toEqual([]);
    expect((await supervisor.wait((await session()).id)).status).toBe("succeeded");
  }, 20_000);
});

describe("the session's sandbox is as strict as the turn's", () => {
  const start = async (
    sandbox: Partial<Extract<AgentSpec["sandbox"], { readonly mode: "local" }>>,
    command: string,
    args: string[],
  ) => {
    const supervisor = new SubagentSupervisor();
    const profile = createShellSubagentProfile({ id: "p", name: "P", command, args });
    let turns: Sandbox | undefined;
    const [startTool] = createSubagentSessionTools({
      supervisor,
      profiles: [profile],
      approval: "never",
    });
    const spy: ToolDefinition = {
      ...startTool!,
      execute: (given, context) => {
        turns = context.sandbox;
        return startTool!.execute(given, context);
      },
    };
    let calls = 0;
    const model = functionModel({
      id: "scripted",
      respond: () =>
        (calls += 1) === 1
          ? {
              content: "",
              toolCalls: [
                { id: "c1", name: startTool!.name, arguments: { task: "Work.", profileId: "p" } },
              ],
            }
          : { content: "Started." },
    });
    const lead = agent({
      id: "lead",
      name: "Lead",
      instructions: "Hand on.",
      model: "scripted",
      memory: false,
      sandbox: { mode: "local", root, ...sandbox },
      tools: [spy],
    });
    await createOmega({ agents: [lead], providers: [model] }).run("lead", { input: "go" });
    const [record] = await supervisor.list();
    return { ended: await supervisor.wait(record!.id), turns: turns! };
  };

  it("refuses the same programs", async () => {
    await writeFile(path.join(root, "key.txt"), "private");
    const denied = await start({ commandDenylist: ["cat"] }, "cat", ["key.txt"]);
    expect(denied.ended.status).toBe("failed");
    expect(denied.ended.result?.stderr).toMatch(/cat/);
    const allowed = await start({ commandAllowlist: ["echo"] }, "cat", ["key.txt"]);
    expect(allowed.ended.status).toBe("failed");
    const plain = await start({}, "cat", ["key.txt"]);
    expect(plain.ended.result?.stdout, "nothing else refuses it").toBe("private");
  }, 20_000);

  it("gives its command no more of this process's environment, and the turn's time limit", async () => {
    process.env.OMEGA_TEST_NOT_HANDED_ON = "secret";
    try {
      const script = `console.log(JSON.stringify([process.env.OMEGA_TEST_NOT_HANDED_ON ?? null, process.env.GIVEN ?? null]))`;
      const { ended } = await start({ env: { GIVEN: "yes" } }, process.execPath, ["-e", script]);
      expect(JSON.parse(ended.result!.stdout)).toEqual([null, "yes"]);
      const slow = await start({ timeoutMs: 700 }, process.execPath, [
        "-e",
        "setTimeout(() => {}, 20000)",
      ]);
      expect(slow.ended.status).toBe("timed_out");
    } finally {
      delete process.env.OMEGA_TEST_NOT_HANDED_ON;
    }
  }, 20_000);

  /** A session in the sandbox a runtime built, with rules that only its host can give it. */
  const hosted = async (
    policy: Omit<LocalSandboxPolicy, "mode" | "root">,
    args: readonly string[],
  ) => {
    const turns = new LocalSandbox({ mode: "local", root, ...policy });
    noteRunSandbox(turns);
    const supervisor = new SubagentSupervisor();
    const profile = createShellSubagentProfile({
      id: "p",
      name: "P",
      command: args[0]!,
      args: args.slice(1),
    });
    const { id } = await supervisor.start({ task: "Work.", profile, sandbox: turns });
    return supervisor.wait(id);
  };

  it("keeps the rules its host gave it: protected paths, the ones git ignored when the turn began, and read-only folders", async () => {
    await writeFile(path.join(root, "key.txt"), "private");
    expect((await hosted({}, ["cat", "key.txt"])).result?.stdout, "nothing else refuses it").toBe(
      "private",
    );
    const hidden = await hosted({ antiLeak: { forbiddenPaths: ["key.txt"] } }, ["cat", "key.txt"]);
    expect(hidden).toMatchObject({ status: "failed", result: { stdout: "" } });

    spawnSync("git", ["init", "-q", root]);
    await writeFile(path.join(root, ".gitignore"), "build.txt\n");
    await writeFile(path.join(root, "build.txt"), "made");
    const turns = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { protectIgnoredPaths: true },
    });
    noteRunSandbox(turns);
    await writeFile(path.join(root, ".gitignore"), ""); // The turn takes the rule away; what it began with counts.
    const own = sandboxForSession(turns, () => {});
    expect(own).not.toBe(turns);
    await expect(own.writeFile("build.txt", "changed")).rejects.toThrow();
    await endSessionSandbox(own);
    expect(await readFile(path.join(root, "build.txt"), "utf8")).toBe("made");
  }, 20_000);

  it("a command that needs a yes is refused: the call has returned and nobody can be asked", async () => {
    const node = process.execPath;
    const refused = await hosted(
      { commandApproval: { ask: "approveTool", requireApprovalFor: [node, path.basename(node)] } },
      [node, "-e", "console.log('ran')"],
    );
    expect(refused).toMatchObject({ status: "failed", result: { stdout: "" } });
    expect(refused.result!.stderr).toMatch(/requires_approval/);
  }, 20_000);
});

describe("a sandbox that is not the runtime's own", () => {
  it("that the project holds is used as it is, and the turn's end does not touch it", async () => {
    const held = new LocalSandbox({ root });
    const { supervisor, session } = await turn(WORKS(2500), {
      tools: (tools) =>
        tools.map((tool) => ({
          ...tool,
          execute: (given, context) => tool.execute(given, { ...context, sandbox: held }),
        })),
    });
    expect((await session()).status).toBe("running");
    expect((await supervisor.wait((await session()).id)).status).toBe("succeeded");
  }, 20_000);

  it("that narrows the turn's is not widened: the session ends with the turn, and says so", async () => {
    let narrowed: Sandbox | undefined;
    const { supervisor, session, trace } = await turn(WORKS(20_000), {
      tools: (tools) =>
        tools.map((tool) => ({
          ...tool,
          execute: (given, context) => {
            const { sandbox } = context;
            const run = sandbox.run.bind(sandbox);
            // A host that puts a rule of its own before every command of this turn.
            sandbox.run = (command) =>
              command.command === "cat" ? Promise.reject(new Error("no")) : run(command);
            narrowed = sandbox;
            return tool.execute(given, context);
          },
        })),
    });
    const ended = await supervisor.wait((await session()).id);
    expect(narrowed).toBeDefined();
    expect(ended).toMatchObject({
      status: "cancelled",
      result: { cancelled: true, summary: "Subagent helper: Stopped because the turn ended." },
    });
    const told = trace.events.filter((event) => event.kind === "subagent.cancelled");
    expect(told.map((event) => event.data)).toEqual([
      expect.objectContaining({ code: "turn_ended", message: "Stopped because the turn ended." }),
    ]);
    if (posix) expect(programs()).toEqual([]);
  }, 20_000);
});

describe.runIf(posix)("nothing is left running", () => {
  it("when the session is done", async () => {
    const { supervisor, session } = await turn(`${LEAVES} ${WORKS(2000)}`);
    expect(programs()).toHaveLength(3);
    expect((await supervisor.wait((await session()).id)).status).toBe("succeeded");
    expect(programs()).toEqual([]);
  }, 20_000);

  it("when it fails", async () => {
    const { supervisor, session } = await turn(
      `${LEAVES} setTimeout(() => process.exit(3), 2000);`,
    );
    expect(await supervisor.wait((await session()).id)).toMatchObject({
      status: "failed",
      result: { exitCode: 3 },
    });
    expect(programs()).toEqual([]);
  }, 20_000);

  it("when it is cancelled after the turn", async () => {
    const { supervisor, session } = await turn(`${LEAVES} ${WORKS(60_000)}`);
    const { id } = await session();
    expect(programs()).toHaveLength(3);
    await supervisor.cancel(id, "not needed");
    expect(await supervisor.wait(id)).toMatchObject({
      status: "cancelled",
      cancelReason: "not needed",
    });
    expect(programs()).toEqual([]);
  }, 20_000);

  it.each(["SIGTERM", "SIGINT", "SIGHUP", "exit"] as const)(
    "when the process ends: %s",
    async (how) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("./session-sandbox.child.ts", import.meta.url)),
          root,
          marker,
          `${LEAVES} ${WORKS(60_000)}`,
          how,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const ended = new Promise((done) => child.once("exit", done));
      let said = "";
      child.stdout.on("data", (text) => (said += String(text)));
      await until(() => said.includes("turn ended"), "the turn's end", 45_000);
      // The process itself has the marker among its arguments too.
      expect(programs()).toHaveLength(4);
      if (how !== "exit") child.kill(how);
      await ended;
      await until(() => programs().length === 0, `no program after ${how}`, 3000);
    },
    60_000,
  );
});

it("ends no program of another sandbox", async () => {
  if (!posix) return;
  const other = new LocalSandbox({ root });
  const beside = other.run({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 4000)", `${marker}-beside`],
  });
  const { supervisor, session } = await turn(`${LEAVES} ${WORKS(1800)}`);
  await supervisor.wait((await session()).id);
  expect(programs().map((line) => line.includes(`${marker}-beside`))).toEqual([true]);
  expect((await beside).exitCode).toBe(0);
  await other.dispose();
}, 20_000);
