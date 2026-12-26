/**
 * `omega society run --member-copies` at a terminal, with no injected `confirm`: the approval cards a person answers,
 * what reaches the workspace after approve, deny and a mix of both, and the exit code. The terminal is a pair of
 * streams that say they are TTYs, answered card by card; every model is scripted, with no network.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import {
  runSocietyRunSubcommand,
  type SocietyModelResolution,
  type SocietyRunIo,
} from "./society-run-command.js";

/** How many parts of the CLI want the terminal to mark pastes now, and how often that went back to none. */
const marks = vi.hoisted(() => ({ wanted: 0, turnedOff: 0 }));
vi.mock("./terminal-paste-marks.js", () => ({
  holdPasteMarks: () => {
    marks.wanted += 1;
    return () => {
      marks.wanted -= 1;
      if (marks.wanted === 0) marks.turnedOff += 1;
    };
  },
}));
let home: string;
let workspace: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-mct-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-mct-ws-"));
  await writeFile(path.join(workspace, "keep.txt"), "kept\n", "utf8");
});
afterEach(async () => {
  unasked.command = undefined;
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

type Step = { readonly name: string; readonly arguments: JsonObject };
const write = (file: string, content: string): Step => ({
  name: "file_write",
  arguments: { path: file, content },
});

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string"
    ? content
    : content.map((part) => ("text" in part ? String(part.text) : "")).join("");

/** Plans one subtask per name, each after the ones `after` gives it; its member makes its calls one after another, then answers. */
function membersThatCall(
  plan: Readonly<Record<string, readonly Step[]>>,
  toolResults: string[] = [],
  after: Readonly<Record<string, readonly string[]>> = {},
): ModelProvider {
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  return {
    id: "scripted-member-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        return {
          content: JSON.stringify({
            mode: "society",
            rationale: "independent parts",
            subtasks: Object.keys(plan).map((name) => ({
              id: name,
              objective: `Do part <${name}>`,
              role: "implement",
              dependsOn: after[name] ?? [],
              successCriterion: `part ${name} is done`,
            })),
          }),
          usage,
        };
      }
      const prompt = request.messages.map((message) => textOf(message.content)).join("\n");
      if (prompt.includes("Propose the specialist roster"))
        return { content: "writer-one, writer-two", usage };
      const name = Object.keys(plan).find((candidate) =>
        prompt.includes(`Assigned society subtask:\nDo part <${candidate}>`),
      );
      if (name === undefined || !request.tools.some((tool) => tool.name === "file_write"))
        return { content: "The parts were worked on.", usage };
      const results = request.messages.filter((message) => message.role === "tool");
      if (results.length > 0) toolResults.push(textOf(results.at(-1)!.content));
      const step = plan[name]![results.length];
      return step === undefined
        ? { content: `Part ${name} is finished.`, usage }
        : {
            content: "",
            toolCalls: [
              { id: `call-${name}-${results.length}`, name: step.name, arguments: step.arguments },
            ],
            usage,
          };
    },
  };
}

interface Terminal {
  readonly io: NonNullable<SocietyRunIo["terminal"]>;
  /** Each card's text, in the order they were shown. */
  readonly cards: string[];
  /** Types these characters, with no Enter. */
  readonly type: (keys: string) => void;
  /** The most cards that were ever waiting for an answer at the same time. */
  readonly mostOpen: () => number;
}

/** The time a person takes at least, in steps: a blocked event loop delays them as it delays the card's own wait. */
async function aMomentLater(): Promise<void> {
  for (let step = 0; step < 5; step += 1) await new Promise((resolve) => setTimeout(resolve, 50));
}
/** A person at a terminal: `answer` gets each card's text and returns the line to type (undefined: types nothing). */
function terminal(answer: (card: string) => string | undefined): Terminal {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  const cards: string[] = [];
  let shown = "",
    open = 0,
    most = 0;
  stdout.on("data", (chunk: Buffer) => {
    shown += chunk.toString("utf8");
    for (
      let end = shown.indexOf("(default: deny) >");
      end >= 0;
      end = shown.indexOf("(default: deny) >")
    ) {
      const card = shown.slice(0, end);
      shown = shown.slice(end + "(default: deny) >".length);
      cards.push(card);
      open += 1;
      most = Math.max(most, open);
      const line = answer(card);
      if (line !== undefined)
        void aMomentLater().then(() => {
          open -= 1;
          stdin.write(`${line}\r`);
        });
    }
  });
  return {
    io: { stdin, stdout },
    cards,
    type: (keys) => void stdin.write(keys),
    mostOpen: () => most,
  };
}

/** The environment of each sandbox an approval gate inspects commands in. */
const gates = vi.hoisted(() => [] as { env: Readonly<Record<string, string>> }[]);
/** A command the gate lets run unasked, as a trusted directory does for a low-risk one on a host that confines it. */
const unasked = vi.hoisted(() => ({ command: undefined as string | undefined }));
vi.mock("./chat/approval-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/approval-gate.js")>();
  return {
    ...actual,
    makeChatApproveTool: (...args: Parameters<typeof actual.makeChatApproveTool>) => {
      const policy = (args[2] as unknown as { policy: { env?: Record<string, string> } }).policy;
      gates.push({ env: policy.env ?? {} });
      const gate = actual.makeChatApproveTool(...args);
      return async (...call: Parameters<typeof gate>) =>
        unasked.command !== undefined && call[0].arguments["command"] === unasked.command
          ? { approved: true }
          : await gate(...call);
    },
  };
});
const isEndCard = (card: string): boolean => card.includes("society_member_copies");

async function run(
  provider: ModelProvider,
  at: Terminal | undefined,
  extra: readonly string[] = [],
  resolve = async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
  json = true,
  env: NodeJS.ProcessEnv = {},
) {
  let out = "",
    err = "";
  const code = await runSocietyRunSubcommand(
    [
      "--goal",
      "Do the parts",
      "--model",
      "x:y",
      "--member-copies",
      ...(json ? ["--json"] : []),
      ...extra,
    ],
    {
      stdout: {
        write: (chunk: string) => {
          out += chunk;
          return true;
        },
      },
      stderr: {
        write: (chunk: string) => {
          err += chunk;
          return true;
        },
      },
      env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home, NO_COLOR: "1", ...env },
      resolveModel: resolve,
      workspaceRoot: workspace,
      terminal: at?.io ?? { stdin: new PassThrough(), stdout: new PassThrough() },
    },
  );
  return {
    code,
    err,
    out,
    report: (out === "" || !json ? undefined : JSON.parse(out)) as {
      deliverable: boolean;
      terminatedBy: string | null;
      result: string;
      memberCopies: {
        approved: boolean;
        applied: string[];
        conflicts: string[];
        conflictNotes: string[];
        notApplied: { path: string; reason: string }[];
        kept: string | null;
        status: string;
      };
    },
  };
}

const filesIn = async (): Promise<string[]> =>
  (await readdir(workspace)).filter((name) => name !== ".omega").sort();

// The first run loads the whole society and chat stack, which alone takes several seconds.
describe("omega society run --member-copies at a terminal", { timeout: 90_000 }, () => {
  it.each(["fixed", "tree"])(
    "shows one card at a time, each naming its member, then applies what was approved (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, err, report } = await run(
        membersThatCall({
          alpha: [write("alpha.txt", "alpha\n")],
          beta: [write("beta.txt", "beta\n")],
        }),
        at,
        ["--route", route],
      );
      expect(code, err).toBe(0);
      const memberCards = at.cards.filter((card) => !isEndCard(card));
      expect(memberCards).toHaveLength(2);
      const names = memberCards.map((card) => /from +: society member (\S+)/u.exec(card)?.[1]);
      expect(names.every((name) => name !== undefined)).toBe(true);
      expect(new Set(names).size).toBe(2);
      expect(at.mostOpen()).toBe(1);
      const endCards = at.cards.filter(isEndCard);
      expect(endCards).toHaveLength(1);
      expect(at.cards.at(-1)).toBe(endCards[0]);
      expect(endCards[0]).toContain("added    alpha.txt");
      expect(endCards[0]).toContain("added    beta.txt");
      expect(await readFile(path.join(workspace, "alpha.txt"), "utf8")).toBe("alpha\n");
      expect(await readFile(path.join(workspace, "beta.txt"), "utf8")).toBe("beta\n");
      expect(report.memberCopies.applied).toEqual(["alpha.txt", "beta.txt"]);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    },
  );

  it("applies the approved files and never a declined one", async () => {
    const at = terminal((card) => (card.includes("write beta.txt") ? "d" : "o"));
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    const end = at.cards.find(isEndCard);
    expect(end).toContain("added    alpha.txt");
    expect(end).not.toContain("beta.txt");
    expect(await filesIn()).toEqual(["alpha.txt", "keep.txt"]);
    expect(report.memberCopies.status).toMatch(
      /Applied 1 file to your tree\. 1 member write or command was refused\.$/u,
    );
    expect(report.result).toContain(report.memberCopies.status);
  });
  it("has the terminal mark pastes from before the first card until the run ends, between cards too", async () => {
    marks.turnedOff = 0;
    const wanted: number[] = [];
    const at = terminal(() => {
      wanted.push(marks.wanted);
      return "o";
    });
    const { code } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(wanted).toHaveLength(3);
    expect(Math.min(...wanted)).toBeGreaterThan(0);
    expect(marks).toEqual({ wanted: 0, turnedOff: 1 });
  });
  it("a run that applied one file and left another in conflict says so", async () => {
    const at = terminal(() => "o");
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n"), write("keep.txt", "from alpha\n")],
        beta: [write("keep.txt", "from beta\n")],
      }),
      at,
    );
    expect(code).toBe(1);
    expect(report.memberCopies.applied).toEqual(["alpha.txt"]);
    expect(report.terminatedBy).toBe(
      "applied 1 file, but 1 file had conflicts and was left as in your tree",
    );
    expect(await readFile(path.join(workspace, "keep.txt"), "utf8")).toBe("kept\n");
  });
  it.each<[string, string, () => void]>([
    [
      "its folder is read-only",
      "locked/new.txt",
      () => chmodSync(path.join(workspace, "locked"), 0o555),
    ],
    ["you changed it", "mine.txt", () => writeFileSync(path.join(workspace, "mine.txt"), "mine\n")],
  ])(
    "a run that could not apply one approved file because %s is not a success",
    async (_why, name, block) => {
      mkdirSync(path.join(workspace, "locked"));
      writeFileSync(path.join(workspace, "mine.txt"), "start\n");
      const at = terminal((card) => {
        if (isEndCard(card)) block();
        return "o";
      });
      const { code, report } = await run(
        membersThatCall({ alpha: [write("alpha.txt", "alpha\n")], beta: [write(name, "beta\n")] }),
        at,
      );
      chmodSync(path.join(workspace, "locked"), 0o755);
      expect(report.memberCopies.applied).toEqual(["alpha.txt"]);
      expect(report.memberCopies.status).toContain(name);
      expect(report).toMatchObject({
        deliverable: false,
        terminatedBy: "applied 1 file, but 1 file could not be applied",
      });
      expect(code).toBe(1);
    },
  );
  it("a file you changed the same way yourself is not missing", async () => {
    const at = terminal((card) => {
      if (isEndCard(card)) writeFileSync(path.join(workspace, "beta.txt"), "beta\n");
      return "o";
    });
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(report.memberCopies.applied).toEqual(["alpha.txt", "beta.txt"]);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(code).toBe(0);
  });
  it("applies nothing when the staged copy changed while the end card was open", async () => {
    const at = terminal((card) => {
      if (isEndCard(card)) {
        const copies = path.join(workspace, ".omega", "society-copies");
        writeFileSync(path.join(copies, readdirSync(copies)[0]!, "root", "late.txt"), "late\n");
      }
      return "o";
    });
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(1);
    expect(report.memberCopies).toMatchObject({ approved: false, applied: [] });
    expect(report.memberCopies.status).toContain("the staged copy changed while the change card");
    expect(existsSync(report.memberCopies.kept!)).toBe(true);
    expect(await filesIn()).toEqual(["keep.txt"]);
  });
  it("lists a file name with a line break as one entry", async () => {
    const at = terminal(() => "o");
    const { code } = await run(
      membersThatCall({
        alpha: [
          { name: "shell", arguments: { command: "printf x > $'one\\n  added    two.txt'" } },
        ],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    const end = at.cards.find(isEndCard)!;
    expect(end).toContain("2 files");
    expect(end).toContain('added    "one\\n  added    two.txt"');
  });
  it.each(["fixed", "tree"])(
    "the end card closes at the time limit: nothing is applied and the staged copy is kept (--route %s)",
    async (route) => {
      const at = terminal((card) => (isEndCard(card) ? undefined : "o"));
      const { code, report } = await run(
        membersThatCall({
          alpha: [write("alpha.txt", "alpha\n")],
          beta: [write("beta.txt", "beta\n")],
        }),
        at,
        ["--route", route, "--max-seconds", "8"],
      );
      expect(at.cards.filter(isEndCard)).toHaveLength(1);
      expect(code).toBe(1);
      expect(report).toMatchObject({
        deliverable: false,
        terminatedBy: "stopped at the 8 s time limit (--max-seconds)",
      });
      expect(report.memberCopies).toMatchObject({ approved: false, applied: [] });
      expect(existsSync(report.memberCopies.kept!)).toBe(true);
      expect(report.result).toContain(report.memberCopies.kept!);
      expect(await filesIn()).toEqual(["keep.txt"]);
    },
  );
  it("a run whose changes were applied delivers, also when its limit passes while it writes the answer", async () => {
    let approved = false;
    const at = terminal((card) => {
      approved ||= isEndCard(card);
      return "o";
    });
    const members = membersThatCall({
      alpha: [write("alpha.txt", "alpha\n")],
      beta: [write("beta.txt", "beta\n")],
    });
    const slowEnd: ModelProvider = {
      ...members,
      async generate(request) {
        if (approved) await new Promise((resolve) => setTimeout(resolve, 9_000));
        return members.generate(request);
      },
    };
    const { code, report } = await run(slowEnd, at, ["--max-seconds", "8"]);
    expect(code).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report.result).not.toMatch(/I stopped before|Partial result/u);
    expect(report.memberCopies.applied).toEqual(["alpha.txt", "beta.txt"]);
    expect(await filesIn()).toEqual(["alpha.txt", "beta.txt", "keep.txt"]);
  });

  it.each(["fixed", "tree"])(
    "a %s run whose limit passes after an approved file could not be applied is not a success",
    async (route) => {
      mkdirSync(path.join(workspace, "locked"));
      let approved = false;
      const at = terminal((card) => {
        if (isEndCard(card)) {
          approved = true;
          chmodSync(path.join(workspace, "locked"), 0o555);
        }
        return "o";
      });
      const members = membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("locked/new.txt", "beta\n")],
      });
      const slowEnd: ModelProvider = {
        ...members,
        async generate(request) {
          if (approved) await new Promise((resolve) => setTimeout(resolve, 9_000));
          return members.generate(request);
        },
      };
      const { code, report } = await run(slowEnd, at, ["--route", route, "--max-seconds", "8"]);
      chmodSync(path.join(workspace, "locked"), 0o755);
      expect(report.memberCopies.applied).toEqual(["alpha.txt"]);
      expect(report).toMatchObject({
        deliverable: false,
        terminatedBy: "applied 1 file, but 1 file could not be applied",
      });
      expect(code).toBe(1);
    },
  );
  it("keeps the approved version when another member's write of the same file is declined", async () => {
    const at = terminal((card) =>
      card.includes("+ from beta") || card.includes("+from beta") ? "d" : "o",
    );
    const { code } = await run(
      membersThatCall({
        alpha: [write("keep.txt", "from alpha\n")],
        beta: [write("keep.txt", "from beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(await readFile(path.join(workspace, "keep.txt"), "utf8")).toBe("from alpha\n");
  });

  it("a declined write cannot be made through the member's shell", async () => {
    const at = terminal((card) => (card.includes("write alpha.txt") ? "d" : "o"));
    const { code, report } = await run(
      membersThatCall({
        alpha: [
          write("alpha.txt", "alpha\n"),
          { name: "shell", arguments: { command: "echo alpha > alpha.txt" } },
        ],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(at.cards.some((card) => card.includes("echo alpha"))).toBe(false);
    expect(await filesIn()).toEqual(["beta.txt", "keep.txt"]);
    expect(report.memberCopies.applied).toEqual(["beta.txt"]);
  });

  it("a member's next card shows the change against the file as its own copy has it", async () => {
    const at = terminal(() => "o");
    const { code } = await run(
      membersThatCall({
        alpha: [write("keep.txt", "first\n"), write("keep.txt", "second\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    const second = at.cards.find((card) => /\+ ?second/u.test(card));
    expect(second).toMatch(/- ?first/u);
    expect(second).not.toMatch(/- ?kept/u);
    expect(await readFile(path.join(workspace, "keep.txt"), "utf8")).toBe("second\n");
  });

  it("shows a long new file whole, so it can be approved", async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`);
    const at = terminal(() => "o");
    const { code } = await run(
      membersThatCall({
        alpha: [write("long.txt", `${lines.join("\n")}\n`)],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(at.cards.find((card) => card.includes("write long.txt"))).toContain("line 120");
    expect(await readFile(path.join(workspace, "long.txt"), "utf8")).toBe(`${lines.join("\n")}\n`);
  });

  it("a run whose every write was declined is not a success", async () => {
    const at = terminal(() => "d");
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(1);
    expect(at.cards.filter(isEndCard)).toHaveLength(0);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 2 member writes or commands were refused and no file changed",
    });
    expect(await filesIn()).toEqual(["keep.txt"]);
  });

  it.each(["fixed", "tree"])(
    "a run whose members proposed no change is a success, and asks nothing (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, err, report } = await run(membersThatCall({ alpha: [], beta: [] }), at, [
        "--route",
        route,
      ]);
      expect(code, err).toBe(0);
      expect(at.cards).toHaveLength(0);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(report.memberCopies).toMatchObject({ applied: [], kept: null });
      expect(await filesIn()).toEqual(["keep.txt"]);
    },
  );
  it("a refused command with no file change is not a success: the command could have written files", async () => {
    const at = terminal(() => "d");
    const { code, report } = await run(
      membersThatCall({
        alpha: [{ name: "shell", arguments: { command: "node --version" } }],
        beta: [],
      }),
      at,
    );
    expect(at.cards).toHaveLength(1);
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 1 member write or command was refused and no file changed",
    });
  });
  it("an approved command that changes no file leaves nothing to apply and is a success", async () => {
    const at = terminal(() => "o");
    const { code, report } = await run(
      membersThatCall({
        alpha: [{ name: "shell", arguments: { command: "node --version" } }],
        beta: [],
      }),
      at,
    );
    expect(at.cards).toHaveLength(1);
    expect(code).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
  });
  it.each(["fixed", "tree"])(
    "an approved change that could not be merged is not a success (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, report } = await run(
        membersThatCall({
          alpha: [{ name: "shell", arguments: { command: "pwd > where.txt" } }],
          beta: [],
        }),
        at,
        ["--route", route],
      );
      // Core sends the unmerged part to a follow-up team, whose member asks again.
      expect(at.cards.some((card) => card.includes("pwd > where.txt"))).toBe(true);
      expect(at.cards.filter(isEndCard)).toHaveLength(0);
      expect(code).toBe(1);
      expect(report.deliverable).toBe(false);
      expect(report.terminatedBy).toBe(
        "nothing was applied to this directory: 1 file could not be applied",
      );
      expect(report.memberCopies.status).toMatch(
        /A change in \d+ member cop(?:y|ies) could not be merged/u,
      );
      expect(report.memberCopies.status).not.toContain("No file changed");
      expect(await filesIn()).toEqual(["keep.txt"]);
    },
  );
  it.each(["fixed", "tree"])(
    "a change left out of the merge counts as not applied (--route %s)",
    async (route) => {
      mkdirSync(path.join(workspace, "docs"));
      writeFileSync(path.join(workspace, "docs", "old.txt"), "old\n");
      const { code, report } = await run(
        membersThatCall({
          alpha: [
            { name: "shell", arguments: { command: "rm -r docs && ln -s keep.txt docs" } },
            write("alpha.txt", "alpha\n"),
          ],
          beta: [write("docs/new.txt", "new\n"), write("beta.txt", "beta\n")],
        }),
        terminal(() => "o"),
        ["--route", route],
      );
      expect(report.memberCopies.applied).toEqual(
        expect.arrayContaining(["alpha.txt", "beta.txt"]),
      );
      expect(report.memberCopies.applied).not.toContain("docs/new.txt");
      expect(report.memberCopies.status).toContain("docs/new.txt");
      expect(report).toMatchObject({
        deliverable: false,
        terminatedBy: `applied ${report.memberCopies.applied.length} files, but 1 file could not be applied`,
      });
      expect(code).toBe(1);
    },
  );
  it.each(["fixed", "tree"])(
    "packages a member installs in its copy are not missing work (--route %s)",
    async (route) => {
      const { code, report } = await run(
        membersThatCall({
          alpha: [
            {
              name: "shell",
              arguments: {
                command:
                  "mkdir -p node_modules/pkg && echo x > node_modules/pkg/index.js && echo {} > package-lock.json",
              },
            },
          ],
          beta: [write("beta.txt", "beta\n")],
        }),
        terminal(() => "o"),
        ["--route", route],
      );
      expect(report.memberCopies).toMatchObject({
        applied: ["beta.txt", "package-lock.json"],
        notApplied: [],
        kept: null,
      });
      expect(report.memberCopies.status).toContain(
        "Never merged, so not brought in: node_modules.",
      );
      expect(report.memberCopies.status).not.toMatch(/could not be|Left out/u);
      expect(existsSync(path.join(workspace, "node_modules"))).toBe(false);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(code).toBe(0);
    },
  );
  it.each(["fixed", "tree"])(
    "a run whose members only installed packages has nothing to apply and is a success (--route %s)",
    async (route) => {
      const at = terminal(() => "o");
      const { code, report } = await run(
        membersThatCall({
          alpha: [
            {
              name: "shell",
              arguments: { command: "mkdir node_modules && echo x > node_modules/x.js" },
            },
          ],
          beta: [],
        }),
        at,
        ["--route", route],
      );
      expect(at.cards.filter(isEndCard)).toHaveLength(0);
      expect(report.memberCopies).toMatchObject({ applied: [], notApplied: [], kept: null });
      expect(report.memberCopies.status).toContain(
        "No file changed, so nothing was applied. Never merged, so not brought in: node_modules.",
      );
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(code).toBe(0);
    },
  );
  it("each member's commands run with a lane of their own, and its gate inspects them with the same one", async () => {
    gates.length = 0;
    const names = ["OMEGA_LANE_ID", "COMPOSE_PROJECT_NAME", "OMEGA_LANE_PORT"];
    const print = (file: string): Step => ({
      name: "shell",
      arguments: { command: `printenv ${names.join(" ")} > ${file}.txt` },
    });
    const { code, err } = await run(
      membersThatCall({ alpha: [print("alpha")], beta: [print("beta")] }),
      terminal(() => "o"),
    );
    expect(code, err).toBe(0);
    const lanes = await Promise.all(
      ["alpha", "beta"].map(async (file) =>
        (await readFile(path.join(workspace, `${file}.txt`), "utf8")).trimEnd().split("\n"),
      ),
    );
    for (const lane of lanes) {
      expect(lane).toHaveLength(names.length);
      const gate = gates.filter(({ env }) => env["OMEGA_LANE_ID"] === lane[0]);
      expect(gate.length).toBeGreaterThan(0);
      expect(names.map((name) => gate[0]!.env[name])).toEqual(lane);
    }
    expect(lanes[0]![0]).not.toBe(lanes[1]![0]);
    expect(lanes[0]![1]).not.toBe(lanes[1]![1]);
    // No gate of the run, the members' or the shared one, is without a lane.
    expect(gates.every(({ env }) => env["OMEGA_LANE_ID"] !== undefined)).toBe(true);
  });
  // What a later member does to a file whose change by an earlier one was left out. It never saw that change.
  const later: readonly (readonly [string, string])[] = [
    ["does nothing to it", "true"],
    ["adds a line", "echo more >> where.txt"],
    ["writes it anew", "echo new > where.txt"],
    ["writes the same content again", "touch where.txt; cp where.txt w.tmp; mv w.tmp where.txt"],
    ["changes its mode", "touch where.txt; chmod +x where.txt"],
    ["deletes it", "rm -f where.txt"],
    ["renames it", "touch where.txt; mv where.txt moved.txt"],
  ];
  const shell = (command: string): Step => ({ name: "shell", arguments: { command } });
  // It holds the path of the member's own copy, so it is not merged.
  const leavesOut = shell("pwd >> where.txt; echo ok > ok.txt");
  const rounds: readonly (readonly [
    string,
    (step: Step) => Record<string, readonly Step[]>,
    Readonly<Record<string, readonly string[]>>,
    readonly string[],
  ])[] = [
    [
      "in the next wave",
      (step) => ({ alpha: [leavesOut], gamma: [], beta: [step] }),
      { beta: ["alpha"] },
      ["alpha"],
    ],
    [
      "two waves later, after three members worked at once",
      (step) => ({
        alpha: [leavesOut],
        gamma: [write("g.txt", "g\n")],
        delta: [write("d.txt", "d\n")],
        epsilon: [write("e.txt", "e\n")],
        beta: [step],
      }),
      { epsilon: ["alpha", "gamma", "delta"], beta: ["epsilon"] },
      ["alpha"],
    ],
    [
      "before another member's change is left out too",
      (step) => ({ alpha: [leavesOut], gamma: [], beta: [step], delta: [leavesOut], zeta: [] }),
      { beta: ["alpha"], delta: ["beta"], zeta: ["beta"] },
      ["alpha", "delta"],
    ],
  ];
  const cases = later.flatMap(([how, command]) =>
    rounds.flatMap(([when, plan, after, missing], round) =>
      // Every round with --json; the text output and the tree route once for each action.
      (
        [
          ["fixed", true, true],
          ["fixed", false, false],
          ["tree", true, false],
        ] as const
      )
        .slice(0, round === 0 ? 3 : 1)
        .map(([route, there, json]) => ({
          how,
          when,
          plan: plan(shell(command)),
          after,
          missing,
          route,
          what: there ? "a file of the project" : "a new file",
          there,
          output: json ? "--json" : "text",
          json,
        })),
    ),
  );
  it.each(cases)(
    "names a change left out of $what when a later member $how, $when (--route $route, $output)",
    async ({ plan, after, missing, route, there, json }) => {
      if (there) await writeFile(path.join(workspace, "where.txt"), "from before\n", "utf8");
      const at = terminal(() => "o");
      const { code, out, report } = await run(
        membersThatCall(plan, [], after),
        at,
        ["--route", route],
        undefined,
        json,
      );
      const end = at.cards.filter(isEndCard).at(-1)!;
      for (const part of missing) {
        const named = new RegExp(
          `where\\.txt[ :(]+it holds the path of the member's copy .*?changed by \\S+ \\(${part}\\)`,
          "u",
        );
        expect(end).toMatch(named);
        expect(out).toMatch(named);
        if (json) expect(report.memberCopies.status).toMatch(named);
      }
      if (json) {
        // A helper member that repeats an unfinished part leaves its own change out too: one entry for each member.
        const left = report.memberCopies.notApplied;
        expect(new Set(left.map(({ path: file }) => file))).toEqual(new Set(["where.txt"]));
        const members = left.map(({ reason }) => /changed by (\S+ \(\w+\))/u.exec(reason)?.[1]);
        expect(new Set(members).size).toBe(left.length);
        expect(new Set(members.map((member) => /\((\w+)\)/u.exec(member ?? "")?.[1]))).toEqual(
          new Set(missing),
        );
        expect(report.deliverable).toBe(false);
        expect(report.terminatedBy).toContain("1 file could not be applied");
      }
      expect(code).toBe(1);
    },
  );
  it("a conflict stays named, with both members, when a later member changes the file", async () => {
    const at = terminal(() => "o");
    const { code, report } = await run(
      membersThatCall(
        {
          alpha: [write("same.txt", "alpha\n")],
          gamma: [write("same.txt", "gamma\n")],
          beta: [write("same.txt", "beta\n")],
        },
        [],
        { beta: ["alpha", "gamma"] },
      ),
      at,
    );
    expect(await readFile(path.join(workspace, "same.txt"), "utf8")).toBe("beta\n");
    expect(at.cards.at(-1)).toContain("unless a later change to one is listed above");
    expect(report.memberCopies.conflicts).toEqual(["same.txt"]);
    // Its helper members, which repeat the two parts, disagree in the same way.
    const notes = report.memberCopies.conflictNotes;
    expect(notes.length).toBeGreaterThan(0);
    expect(new Set(notes).size).toBe(notes.length);
    for (const note of notes)
      expect(note).toMatch(/^same\.txt: \S+ \(alpha\) and \S+ \(gamma\) changed it differently/u);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy: "applied 1 file, but 1 file had conflicts",
    });
    expect(code).toBe(1);
  });
  it("a file merged in one wave whose later change was left out is missing that change", async () => {
    const { code, report } = await run(
      membersThatCall(
        {
          alpha: [write("where.txt", "first\n")],
          beta: [{ name: "shell", arguments: { command: "pwd > where.txt" } }],
          gamma: [],
          delta: [],
        },
        [],
        { beta: ["alpha"], delta: ["alpha"] },
      ),
      terminal(() => "o"),
    );
    expect(await readFile(path.join(workspace, "where.txt"), "utf8")).toBe("first\n");
    expect(report.memberCopies.applied).toEqual(["where.txt"]);
    expect(new Set(report.memberCopies.notApplied.map((failure) => failure.path))).toEqual(
      new Set(["where.txt"]),
    );
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy: "applied 1 file, but 1 file could not be applied",
    });
    expect(code).toBe(1);
  });
  it("the report names a file you changed during the run among those not applied", async () => {
    const at = terminal((card) => {
      if (isEndCard(card)) writeFileSync(path.join(workspace, "beta.txt"), "mine\n");
      return "o";
    });
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(await readFile(path.join(workspace, "beta.txt"), "utf8")).toBe("mine\n");
    expect(report.memberCopies.applied).toEqual(["alpha.txt"]);
    expect(report.memberCopies.notApplied).toEqual([
      { path: "beta.txt", reason: "it changed in your tree during the run" },
    ]);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy: "applied 1 file, but 1 file could not be applied",
    });
    expect(code).toBe(1);
  });
  it.each([
    ["throws", write("keep.txt/alpha.txt", "alpha\n")],
    [
      "answers ok: false",
      {
        name: "edit_file",
        arguments: { path: "keep.txt", oldString: "not in the file", newString: "changed" },
      },
    ],
  ])("an approved write whose tool %s is not a success", async (_how, step) => {
    // One byte is no UTF-8: whether an edit of this file can work is not certain, so its card comes.
    await writeFile(path.join(workspace, "keep.txt"), Buffer.from("keep\xff\n", "latin1"));
    const results: string[] = [];
    const at = terminal(() => "o");
    const { code, report } = await run(membersThatCall({ alpha: [step], beta: [] }, results), at);
    expect(at.cards, results.join("\n")).toHaveLength(1);
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 1 member write failed and no file changed",
    });
    expect(await filesIn()).toEqual(["keep.txt"]);
  });
  it("an edit whose text is not in the file gets no card, and it is not a success", async () => {
    const results: string[] = [];
    const at = terminal(() => "o");
    const step = {
      name: "edit_file",
      arguments: { path: "keep.txt", oldString: "not in the file", newString: "changed" },
    };
    const { code, report } = await run(membersThatCall({ alpha: [step], beta: [] }, results), at);
    expect(at.cards).toEqual([]);
    expect(results.join("\n")).toContain("oldString not found");
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy:
        "nothing was applied to this directory: 1 member write failed and no file changed",
    });
    expect(await filesIn()).toEqual(["keep.txt"]);
  });
  it("a write that failed and then went through is a success", async () => {
    const at = terminal(() => "o");
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("keep.txt/alpha.txt", "alpha\n"), write("alpha.txt", "alpha\n")],
        beta: [],
      }),
      at,
    );
    expect(code).toBe(0);
    expect(report.memberCopies.applied).toEqual(["alpha.txt"]);
  });
  it("denying the end card applies nothing, keeps the staged copy and is not a success", async () => {
    const at = terminal((card) => (isEndCard(card) ? "d" : "o"));
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
    );
    expect(code).toBe(1);
    expect(report).toMatchObject({
      deliverable: false,
      terminatedBy: "nothing was applied to this directory: the staged changes were not applied",
    });
    expect(report.memberCopies).toMatchObject({ approved: false, applied: [] });
    expect(existsSync(report.memberCopies.kept!)).toBe(true);
    expect(await filesIn()).toEqual(["keep.txt"]);
  });

  it("a card nobody answers closes at the time limit, and nobody is said to have declined", async () => {
    const results: string[] = [];
    const at = terminal(() => undefined);
    const { code, report } = await run(
      membersThatCall(
        { alpha: [write("alpha.txt", "alpha\n")], beta: [write("beta.txt", "beta\n")] },
        results,
      ),
      at,
      ["--max-seconds", "4"],
    );
    expect(code).toBe(1);
    expect(at.cards).toHaveLength(1);
    expect(report.terminatedBy).toBe("stopped at the 4 s time limit (--max-seconds)");
    expect(`${report.result}\n${results.join("\n")}`).not.toMatch(/declined|chose deny/iu);
    expect(await filesIn()).toEqual(["keep.txt"]);
  });

  it("a member's own limit stands still while its card waits: two cards answered later than that apply both files", async () => {
    const at = terminal(() => {
      setTimeout(() => at.type("o\r"), 3_500);
      return undefined;
    });
    const { code, report } = await run(
      membersThatCall({
        alpha: [write("alpha.txt", "alpha\n")],
        beta: [write("beta.txt", "beta\n")],
      }),
      at,
      ["--member-timeout", "3", "--max-seconds", "60"],
    );
    // One for each member, and the one that applies the files.
    expect(at.cards).toHaveLength(3);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(code).toBe(0);
    expect(await filesIn()).toEqual(["alpha.txt", "beta.txt", "keep.txt"]);
  });

  describe.each(["fixed", "tree"])("with nobody to answer, on --route %s", (route) => {
    it("a refused write and command: no card, nothing changes here, and the run still delivers", async () => {
      const results: string[] = [];
      const provider = membersThatCall(
        { alpha: [write("a.txt", "a\n")], beta: [shell("echo b > b.txt")] },
        results,
      );
      const { code, report, err } = await run(provider, undefined, ["--route", route]);
      expect(code).toBe(0);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(report.memberCopies).toMatchObject({ approved: false, applied: [], kept: null });
      expect(report.memberCopies.status).toMatch(
        /No file changed, so nothing was applied\. 2 member writes or commands were refused, as nobody could approve them here\.$/u,
      );
      expect(report.result.split(report.memberCopies.status)).toHaveLength(2);
      expect(results).toHaveLength(2);
      for (const result of results)
        expect(result).toMatch(/requires review; non-interactive sessions|no_interactive_channel/u);
      expect(`${results.join("\n")}${report.result}${err}`).not.toMatch(/declined|chose deny/iu);
      expect(await filesIn()).toEqual(["keep.txt"]);
    });
    it("nothing to change: the result as without a refusal", async () => {
      const { code, report } = await run(membersThatCall({ alpha: [], beta: [] }), undefined, [
        "--route",
        route,
      ]);
      expect(code).toBe(0);
      expect(report.deliverable).toBe(true);
      expect(report.memberCopies.status).toMatch(/No file changed, so nothing was applied\.$/u);
    });
  });
  it("with nobody to answer, changes of a command that needs no approval stay in the kept copy", async () => {
    unasked.command = "echo b > b.txt";
    const provider = membersThatCall({ alpha: [shell(unasked.command)], beta: [] });
    const { code, report } = await run(provider, undefined);
    expect(code).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report.memberCopies.status).toContain(
      "Not applied: nobody could answer the change card; your tree is as it was, and the staged copy is kept at ",
    );
    expect(report.memberCopies.status).not.toContain("refused");
    expect(existsSync(path.join(report.memberCopies.kept!, "root", "b.txt"))).toBe(true);
    expect(await filesIn()).toEqual(["keep.txt"]);
  });
  it("a CI run is not asked, terminal or not", async () => {
    const at = terminal(() => undefined);
    const provider = membersThatCall({ alpha: [write("a.txt", "a\n")], beta: [] });
    const { code, report } = await run(provider, at, [], undefined, true, { CI: "true" });
    expect(code).toBe(0);
    expect(at.cards).toEqual([]);
    expect(report.memberCopies.status).toContain("1 member write or command was refused");
    expect(await filesIn()).toEqual(["keep.txt"]);
  });
  it.each(["member", "end"] as const)(
    "ctrl-c at the %s card stops the run with exit 130",
    async (which) => {
      const at = terminal((card) => (isEndCard(card) === (which === "end") ? undefined : "o"));
      const provider = membersThatCall({ only: [write("a.txt", "a\n")] });
      const ran = run(provider, at, ["--route", "fixed"]);
      const wanted = which === "end" ? 2 : 1;
      while (at.cards.length < wanted) await new Promise((resolve) => setTimeout(resolve, 20));
      await aMomentLater();
      at.type("\x03");
      const { code, report } = await ran;
      expect(code).toBe(130);
      expect(report?.terminatedBy).toBe("interrupted by Ctrl-C (SIGINT)");
      expect(existsSync(path.join(workspace, "a.txt"))).toBe(false);
    },
  );

  it("--member-timeout does not end a member that waits at its card: the run's own limit does", async () => {
    const at = terminal(() => undefined);
    const { code, report } = await run(membersThatCall({ only: [write("a.txt", "a\n")] }), at, [
      "--route",
      "fixed",
      "--member-timeout",
      "2",
      "--max-seconds",
      "7",
    ]);
    expect(at.cards).toHaveLength(1);
    expect(at.cards.some(isEndCard)).toBe(false);
    expect(code).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toBe("stopped at the 7 s time limit (--max-seconds)");
    expect(await filesIn()).toEqual(["keep.txt"]);
  }, 60_000);

  it.each(["fixed", "tree"] as const)(
    "a run whose limit passes right after its changes were applied is not reported as stopped (--route %s)",
    async (route) => {
      const startedAt = Date.now();
      let watching = true;
      /** Holds the event loop past the limit as soon as the approved file is in the workspace. */
      const holdOnceApplied = (): void => {
        if (!watching) return;
        if (!existsSync(path.join(workspace, "a.txt"))) return void setImmediate(holdOnceApplied);
        while (Date.now() - startedAt < 9_000) {
          /* the limit passes here */
        }
      };
      const at = terminal((card) => {
        if (isEndCard(card)) holdOnceApplied();
        return "o";
      });
      const { code, report } = await run(membersThatCall({ only: [write("a.txt", "a\n")] }), at, [
        "--route",
        route,
        "--max-seconds",
        "8",
      ]);
      watching = false;
      expect(await filesIn()).toEqual(["a.txt", "keep.txt"]);
      expect(report.memberCopies.applied).toEqual(["a.txt"]);
      expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(code).toBe(0);
    },
    60_000,
  );
});
