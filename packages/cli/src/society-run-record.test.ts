/**
 * `omega society run --json` says for each member what it answered, on which model, for how many tokens and with which
 * tools, and every run is kept in Omega's home, where `omega runs` shows it later. Before, a member had an id and a status
 * only, and nothing was left once stdout was gone.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  SOCIETY_GOAL_PLANNER_AGENT_ID,
} from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runsCommand } from "./runs-command.js";
import { type SocietyCommandIo, societyCommand } from "./society-command.js";

const PARTS = ["Review alpha.ts", "Review beta.ts"];
const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
/** Looks like a key of a provider; put together here, so that no scanner takes the file for a leak. */
const SECRET = `sk-ant-${"api03"}-${"Abc123Def456Ghi789Jkl012Mno345Pqr678Stu901"}`;
/** Longer than any line that a screen shows of a member. */
const LONG = `finding ${"line of the review. ".repeat(40)}`.trim();

interface Member {
  readonly id: string;
  readonly role: string;
  readonly status: string;
  readonly output?: string | null;
  readonly model?: string | null;
  readonly tokens?: { readonly inputTokens: number; readonly outputTokens: number };
  readonly tools?: readonly { readonly name: string; readonly calls: number }[] | null;
}
interface Report {
  readonly route: string;
  readonly deliverable: boolean;
  readonly result: string;
  readonly members: readonly Member[];
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly record: { readonly id: string; readonly store: string } | null;
}

let workspace: string;
beforeAll(async () => {
  // The members' tool runtime is loaded with the first elastic run: once, outside any test's time limit.
  await import("./society/member-copies-runtime.js");
}, 120_000);
beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-record-"));
  await writeFile(path.join(workspace, "alpha.ts"), "export const alpha = 1;\n");
  await writeFile(path.join(workspace, "beta.ts"), "export const beta = 2;\n");
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const textOf = (request: ModelRequest): string =>
  request.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    )
    .join("\n");

/** Splits the goal into PARTS. On elastic the member of alpha.ts reads its file once; the one of beta.ts reads nothing. */
function teamModel(answer = LONG, failing = false) {
  const spent = { inputTokens: 0, outputTokens: 0 };
  const reply = (request: ModelRequest): Pick<ModelResponse, "content" | "toolCalls"> => {
    const prompt = textOf(request);
    if (request.agent.id === "society-roster-planner") return { content: "reader, critic" };
    if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID)
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "one part for each file",
          subtasks: PARTS.map((objective, i) => ({
            id: `s${i + 1}`,
            objective,
            role: "research",
            dependsOn: [],
            successCriterion: `${objective} is done`,
          })),
        }),
      };
    if (prompt.includes(DECOMPOSE_PROMPT)) return { content: JSON.stringify(PARTS) };
    if (failing) throw new Error("400 the request is not valid");
    const readsFile = prompt.includes("Assigned independent sub-task:\nReview alpha.ts");
    if (readsFile && !request.messages.some((message) => message.role === "tool"))
      return {
        content: "",
        toolCalls: [{ id: "call-1", name: "file_read", arguments: { path: "alpha.ts" } }],
      };
    return { content: answer };
  };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request) {
      const answered = reply(request);
      spent.inputTokens += 10;
      spent.outputTokens += 5;
      return { ...answered, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    },
  };
  return { provider, spent };
}

async function run(
  args: readonly string[],
  provider: ModelProvider,
  env: NodeJS.ProcessEnv = { HOME: workspace, OMEGA_HOME: path.join(workspace, "home") },
) {
  let out = "";
  let err = "";
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => ((out += chunk), true) },
    stderr: { write: (chunk: string) => ((err += chunk), true) },
    env,
    workspaceRoot: workspace,
    isTty: false,
    resolveModel: async () => ({ ok: true, provider, model: "scripted-large" }),
  };
  const goal = ["--goal", "Review alpha.ts and beta.ts"];
  const code = await societyCommand(["run", ...goal, ...args], io);
  return { code, out, err };
}

/** The run as `omega runs get <id> --run-store <store> --json` prints it. */
async function kept({ id, store }: { readonly id: string; readonly store: string }) {
  let out = "";
  const code = await runsCommand(["get", id, "--run-store", store, "--json"], {
    stdout: (text) => {
      out += text;
    },
    stderr: () => undefined,
  });
  expect(code, out).toBe(0);
  return (JSON.parse(out) as { run: Record<string, unknown> }).run as {
    readonly status: string;
    readonly error: string | null;
    readonly startedAt: string | null;
    readonly endedAt: string | null;
    readonly output: { readonly content: string } | null;
    readonly metadata: { readonly societyRun: Omit<Report, "result" | "record"> };
  };
}

describe.each(["elastic", "fixed", "tree"])("omega society run --route %s --json", (route) => {
  it("says for each member its whole output, its model, its tokens and its tools, and keeps the run", async () => {
    const { provider, spent } = teamModel();
    const { code, out, err } = await run(["--route", route, "--json"], provider);
    expect(code, `${out}${err}`).toBe(0);
    const report = JSON.parse(out) as Report;
    expect(report.members).toHaveLength(2);
    for (const member of report.members) {
      expect(member.output).toBe(LONG);
      expect(member.model).toBe("scripted-large");
      expect(member.tokens?.inputTokens).toBeGreaterThan(0);
      expect(member.tools).toBeInstanceOf(Array);
    }
    expect(report.usage).toEqual(spent);
    const inputOfMembers = report.members.reduce((sum, { tokens }) => sum + tokens!.inputTokens, 0);
    expect(inputOfMembers).toBeLessThanOrEqual(report.usage.inputTokens);

    expect(report.record).not.toBeNull();
    const saved = await kept(report.record!);
    expect(saved.status).toBe("succeeded");
    expect(saved.error).toBeNull();
    expect(saved.output?.content).toBe(report.result);
    expect(Date.parse(saved.endedAt!)).toBeGreaterThanOrEqual(Date.parse(saved.startedAt!));
    expect(saved.metadata.societyRun.route).toBe(route);
    expect(saved.metadata.societyRun.members).toEqual(report.members);
  });
});

describe("the members of an elastic run", () => {
  it("show the tools they had and how often each was called, so a member that called none is not one that had none", async () => {
    const { out } = await run(["--route", "elastic", "--json"], teamModel().provider);
    const { members } = JSON.parse(out) as Report;
    const callsOf = (member: Member | undefined) =>
      member?.tools?.find((tool) => tool.name === "file_read")?.calls;
    const [reader, other] = members;
    expect(callsOf(reader)).toBe(1);
    expect(callsOf(other)).toBe(0);
    expect(reader?.tokens).toEqual({ inputTokens: 20, outputTokens: 10 });
    expect(other?.tokens).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it("without tools have an empty list", async () => {
    const { out } = await run(["--route", "tree", "--json"], teamModel().provider);
    const { members } = JSON.parse(out) as Report;
    for (const { tools } of members)
      expect(tools?.filter((tool) => tool.name.startsWith("file_"))).toEqual([]);
  });
});

describe("the record of a run", () => {
  it("is kept without --json too, and stderr says how to read it", async () => {
    const { code, out, err } = await run(["--route", "fixed"], teamModel().provider);
    expect(code, err).toBe(0);
    expect(out).not.toContain("omega runs get");
    const [, id, store] = /omega runs get (\S+) --run-store (\S+)/u.exec(err) ?? [];
    const saved = await kept({ id: id!, store: store! });
    expect(saved.status).toBe("succeeded");
    expect(saved.metadata.societyRun.members).toHaveLength(2);
  });

  it("of a run that did not deliver is a failed one, with its reason", async () => {
    const { code, out } = await run(
      ["--route", "elastic", "--json"],
      teamModel(LONG, true).provider,
    );
    expect(code).toBe(1);
    const report = JSON.parse(out) as Report & { readonly terminatedBy: string };
    const saved = await kept(report.record!);
    expect(saved.status).toBe("failed");
    expect(saved.error).toBe(report.terminatedBy);
  });

  it("holds no secret, and only its owner can read it", async () => {
    const { out } = await run(
      ["--route", "elastic", "--json"],
      teamModel(`The key is ${SECRET} in alpha.ts.`).provider,
    );
    const report = JSON.parse(out) as Report;
    expect(JSON.stringify(report.members)).not.toContain(SECRET);
    expect(JSON.stringify(await kept(report.record!))).not.toContain(SECRET);
    if (process.platform !== "win32")
      expect((await stat(report.record!.store)).mode & 0o077).toBe(0);
  });

  it("that cannot be written does not fail the run", async () => {
    const blocked = path.join(workspace, "blocked");
    await writeFile(blocked, "a file where the folder should be");
    const { code, out, err } = await run(["--route", "tree", "--json"], teamModel().provider, {
      HOME: workspace,
      OMEGA_HOME: blocked,
    });
    expect(code).toBe(0);
    expect((JSON.parse(out) as Report).record).toBeNull();
    expect(err).toContain("this run was not saved");
  });

  it("is not written where the environment names no home", async () => {
    const { code, out } = await run(["--route", "tree", "--json"], teamModel().provider, {});
    expect(code).toBe(0);
    expect((JSON.parse(out) as Report).record).toBeNull();
    expect(existsSync(path.join(workspace, "home"))).toBe(false);
  });
});
