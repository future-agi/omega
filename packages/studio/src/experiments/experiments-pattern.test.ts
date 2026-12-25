// An `output.regex` test in Studio: the same answers as core's judge, a pattern that does not finish fails its own test only.
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateWorkflowJudge,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type WorkflowEvalJudgeSpec,
} from "@omega/core";
import { StudioClient, type StudioExperimentEvaluator } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { checkEvaluators, experimentSuite, scoreRun } from "./evaluators.js";
import { matchesPattern } from "./pattern-check.js";

/** The processes that ran patterns, in the order they started. */
const children = new Set<ChildProcess>();
vi.mock("../module-scope.js", async (original) => {
  const scope = await original<typeof import("../module-scope.js")>();
  return {
    ...scope,
    startInlineProcess: (source: string) => {
      const child = scope.startInlineProcess(source);
      children.add(child);
      return child;
    },
  };
});

const at = new Date(0).toISOString();
const workflow = { id: "w", name: "w", nodes: [], edges: [] } as unknown as AgentWorkflow;
const run = (output: unknown) =>
  ({
    id: "r",
    workflowId: "w",
    traceId: "t",
    status: "succeeded",
    startedAt: at,
    endedAt: at,
    supersteps: 0,
    output,
    steps: [],
    checkpoints: [],
  }) as unknown as AgentWorkflowRunOutput;
const row = { id: "row", input: null, output: null, source: null, createdAt: at };
const score = (judges: StudioExperimentEvaluator[], output: unknown) =>
  scoreRun(experimentSuite("s", [row], judges), workflow, run(output));
const regex = (pattern: string, more: object = {}): StudioExperimentEvaluator => ({
  kind: "output.regex",
  params: { pattern },
  ...more,
});
/** Never finishes on 40 letters: each letter doubles the work. */
const ENDLESS = "(a+)+$";
const LETTERS = `${"a".repeat(40)}!`;

const TOKEN = "studio_experiment_pattern_fixture_000000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-experiment-pattern-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(
    discoverStudioProject(
      fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url)),
    ),
  );
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(
    () => store.close(),
    () => server.close(),
  );
  const api = new StudioClient({ baseUrl: server.url, token: TOKEN });
  await api.addDatasetRow("cases", { input: { question: "Which lane?" } });
  return { api, url: server.url };
}

describe("output.regex in an experiment", () => {
  it("answers as core's judge does, for every kind of output and setting", async () => {
    const outputs = [
      "Order A-17 is on its way",
      "",
      "two\nlines",
      "ÄÖ 日本",
      null,
      17,
      true,
      { order: "A-17" },
      [
        { type: "text", text: "Order" },
        { type: "text", text: "A-17" },
      ],
      ["a", 1],
      undefined,
    ];
    const settings: Array<[string, string?]> = [
      ["Order [A-Z]-\\d+"],
      ["^order", "i"],
      ["^lines$", "m"],
      ["^lines$"],
      ["two.lines", "s"],
      ["\\p{Lu}", "u"],
      ["a", "g"],
      ["O", "y"],
      [""],
      ["(?!)"],
      ["undefined"],
      ["\\d{2}"],
      ["Order\\nA-17"],
    ];
    const extras = [
      {},
      { id: "mine" },
      { weight: 3, required: false },
      { threshold: 0 },
      { threshold: 0.5, weight: 0 },
    ];
    for (const output of outputs)
      for (const [pattern, flags] of settings)
        for (const extra of extras) {
          const judge = {
            ...regex(pattern, extra),
            params: { pattern, ...(flags === undefined ? {} : { flags }) },
          };
          const core = evaluateWorkflowJudge(
            judge as WorkflowEvalJudgeSpec,
            workflow,
            run(output),
            [],
          );
          const { score: total, passed, judges } = await score([judge], output);
          expect(judges).toEqual([core]);
          expect([total, passed]).toEqual([
            core.score,
            core.score >= 1 && (!core.required || core.passed),
          ]);
        }
  });

  it("a pattern that does not finish fails its test, and other work and the next pattern go on", async () => {
    let longest = 0;
    let last = performance.now();
    const clock = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    const [slow, next] = await Promise.all([
      score([regex(ENDLESS, { threshold: 0 }), regex("a!$")], LETTERS),
      score([regex("^a+!$")], LETTERS),
    ]);
    clearInterval(clock);
    expect(slow).toMatchObject({
      passed: false,
      score: 0.5,
      judges: [
        { score: 0, passed: false },
        { score: 1, passed: true },
      ],
    });
    expect(slow.judges[0]!.reason).toBe(
      "The pattern /(a+)+$/ did not finish on the workflow output within 1 second, so this check failed.",
    );
    expect(next).toMatchObject({ passed: true, score: 1 });
    expect(longest).toBeLessThan(700);
  }, 30_000);

  it("the settings check refuses a pattern in core's words", async () => {
    await expect(checkEvaluators([regex("("), regex("[")], workflow)).rejects.toThrow(
      "Invalid regular expression: /(/: Unterminated group",
    );
    await expect(
      checkEvaluators([regex("x", { params: { pattern: "x", flags: "q" } })], workflow),
    ).rejects.toThrow("Invalid flags supplied to RegExp constructor 'q'");
  });

  it("a list of words of 20,000 characters is saved, listed and run with the right answer", async () => {
    const { api, url } = await serve();
    const settled = async (id: string) =>
      vi.waitFor(
        async () => {
          const experiment = await api.experiment(id);
          expect(experiment.status).toBe("completed");
          return experiment;
        },
        { timeout: 30_000, interval: 50 },
      );
    const words = Array.from(
      { length: 2_500 },
      (_, index) => `word${String(index).padStart(4, "0")}`,
    );
    const without = words.join("|"),
      within = [...words, "fast"].join("|");
    expect(without.length).toBeGreaterThan(20_000);
    for (const [name, pattern] of [
      ["within", within],
      ["without", without],
    ] as const)
      expect(
        (
          await api.evaluators.create({
            name,
            judge: { kind: "output.regex", params: { pattern } },
          })
        ).judge.params?.pattern,
      ).toBe(pattern);
    expect((await api.evaluators.list()).evaluators.map((item) => item.name).sort()).toEqual([
      "within",
      "without",
    ]);
    const done = await settled(
      (
        await api.startExperiment({
          dataset: "cases",
          entry: "router",
          evaluators: [{ ref: "within" }, { ref: "without" }],
        })
      ).id,
    );
    expect(done.results[0]!.judges.map((judge) => [judge.id, judge.passed])).toEqual([
      ["within", true],
      ["without", false],
    ]);
    const refused = async (pattern: string) => {
      const response = await fetch(new URL("/studio/v1/evaluators", url), {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "refused",
          judge: { kind: "output.regex", params: { pattern, flags: "v" } },
        }),
      });
      return [
        response.status,
        ((await response.json()) as { error: { message: string } }).error.message,
      ];
    };
    expect(await refused(`${"a".repeat(600)}(`)).toEqual([
      400,
      "$.judge.params.pattern: must be a valid regular expression",
    ]);
  }, 60_000);

  it("a pattern that is slow to read is ended with its process, and the ones behind it are run by a new one", async () => {
    let longest = 0;
    let last = performance.now();
    const clock = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    const emoji = matchesPattern(
      `(?:${"\\p{RGI_Emoji}".repeat(100)}){0,900}x`,
      "v",
      "\u{1F600}".repeat(300),
    );
    const next = matchesPattern("^a+!$", undefined, LETTERS);
    await expect(emoji).resolves.toBe(undefined);
    await expect(next).resolves.toBe(true);
    clearInterval(clock);
    expect(longest).toBeLessThan(700);
    const old = [...children].at(-2)!;
    await vi.waitFor(() => {
      expect(old.signalCode).toBe("SIGKILL");
    });
  }, 30_000);

  it("a process that ends fails the pattern it was at, and the ones behind it are run by a new one", async () => {
    await matchesPattern("a", undefined, "a");
    const ended = matchesPattern(ENDLESS, undefined, LETTERS);
    const next = matchesPattern("^a+!$", undefined, LETTERS);
    [...children].at(-1)!.kill("SIGKILL");
    await expect(ended).rejects.toThrow("The process that runs test patterns ended.");
    await expect(next).resolves.toBe(true);
  }, 30_000);
});
