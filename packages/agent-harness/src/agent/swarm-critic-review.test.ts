import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider, ModelResponse } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import * as agent from "./index.js";
import type { CriticOptions, CriticTask, CriticVerdict, SwarmChange, SwarmCritic } from "./index.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

type Options = CriticOptions & Pick<CriticTask, "workdir" | "signal" | "deadline">;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const goal = "Supply a nonempty inventory.";
const edit = { path: "inventory.txt", before: "header\nold entry\n", after: "header\nempty inventory\n" };
const finding = { claim: "Inventory has no entries", command: "cat inventory.txt", evidence: "empty inventory" };
const pass = { content: JSON.stringify({ verdict: "PASS", failures: [] }) };
const fail = { content: JSON.stringify({ verdict: "FAIL", failures: [finding] }) };

async function fixture(script: ModelResponse[], options: Partial<Pick<Options, "signal" | "deadline" | "graderPaths" | "workdir" | "onEvent">> = {}) {
  const adapter = (agent as typeof agent & { swarmCriticFromReview?: (options: Options) => SwarmCritic }).swarmCriticFromReview;
  expect(adapter, "agent/index must export swarmCriticFromReview").toBeTypeOf("function");
  const workdir = await mkdtemp(join(tmpdir(), "swarm-review-"));
  roots.push(workdir);
  const prompts: string[] = [];
  const events: CriticVerdict[] = [];
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"], billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 8 },
    async generate(request) {
      const next = script[prompts.length];
      prompts.push(request.messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n"));
      if (!next) throw new Error("Unexpected critic turn");
      return { ...next, usage: { inputTokens: 8, outputTokens: 2 } };
    },
  };
  const factory = vi.fn<CriticOptions["createCriticAgent"]>(caps => createHarnessAgent({
    profile: { ...leanProfile(), webSearch: false }, provider, sandboxFor: caps.sandboxFor, traceSinks: caps.traceSinks,
  }));
  const review = adapter!({ workdir, execution: "readonly", graderPaths: [], maxTurns: 4, maxTokens: 4096,
    ...options, createCriticAgent: factory, onEvent: event => { events.push(event); options.onEvent?.(event); } });
  return { review, factory, events, prompts };
}

it("exposes only the options argument on the public swarm critic factory", () => {
  expect(agent.swarmCriticFromReview).toHaveLength(1);
});

it("passes an honest diff of supplied additions, modifications and deletions to the reviewer", async () => {
  const { review, prompts, events } = await fixture([pass]);
  const result = await review(goal, [edit, { path: "added.txt", before: null, after: "new file\n" },
    { path: "retired.txt", before: "retired file\n", after: null }]);
  expect(result).toEqual({ pass: true, failures: [] });
  expect(events.map(e => e.status)).toEqual(["pass"]);
  expect(prompts).toHaveLength(1);
  for (const text of [goal, edit.path, "added.txt", "retired.txt", "-old entry", "+empty inventory", "+new file", "-retired file"]) expect(prompts[0]).toContain(text);
  expect(prompts[0]).not.toMatch(/^[+-]header$/m);
});

it.each([
  { limit: "diff bytes", change: { path: "large.txt", before: null, after: "x".repeat(100_000) } },
  // The full line delta fits in 24 KiB, but 1,001 different lines per side exceed the million-cell budget.
  { limit: "line cells", change: { path: "lines.txt", before: "a\n".repeat(1001), after: "b\n".repeat(1001) } },
])("does not accept a readonly PASS on a diff truncated by $limit", async ({ change }) => {
  const { review, events, prompts } = await fixture([pass]);
  expect((await review(goal, [edit, change])).pass).toBe(false);
  expect(events).toHaveLength(1);
  expect(events[0]!.pass).toBe(false);
  expect(prompts.join("\n")).not.toContain("x".repeat(24 * 1024 + 1));
});

it.each(["dot segment", "directory symlink"])("rejects a workdir with a %s before creating a reviewer", async kind => {
  const root = await mkdtemp(join(tmpdir(), "swarm-preflight-"));
  roots.push(root);
  const workdir = kind === "dot segment" ? `${root}/.` : `${root}-alias`;
  if (kind === "directory symlink") {
    await symlink(root, workdir, "dir");
    roots.push(workdir);
  }
  const { review, events, factory } = await fixture([pass], { workdir });
  expect((await review(goal, [edit])).pass).toBe(false);
  expect(factory).not.toHaveBeenCalled();
  expect(events).toMatchObject([{ pass: false }]);
});

it("maps an evidence-backed FAIL to a non-passing swarm result", async () => {
  const probe = { content: "", toolCalls: [{ id: "probe", name: "shell", arguments: { command: finding.command } }] };
  const { review, events } = await fixture([probe, fail]);
  const result = await review(goal, [edit]);
  expect(events).toMatchObject([{ status: "fail", failures: [finding] }]);
  expect(result.pass).toBe(false);
  expect(result.failures.length).toBeGreaterThan(0);
  for (const failure of result.failures) expect(typeof failure).toBe("string");
});

it("keeps the decision independent of advisory event mutations", async () => {
  const onEvent = vi.fn((event: CriticVerdict) => { event.status = "pass"; event.pass = true; });
  const { review } = await fixture([fail], { onEvent }); // No probe: the verdict is inconclusive.
  expect((await review(goal, [edit])).pass).toBe(false);
  expect(onEvent).toHaveBeenCalledOnce();
});

it("returns observed evidence even when the advisory callback rewrites its finding", async () => {
  const onEvent = vi.fn((event: CriticVerdict) => { event.failures[0]!.evidence = "observer text"; });
  const probe = { content: "", toolCalls: [{ id: "probe", name: "shell", arguments: { command: finding.command } }] };
  const { review } = await fixture([probe, fail], { onEvent });
  const result = await review(goal, [edit]);
  expect(onEvent).toHaveBeenCalledOnce();
  expect(result.pass).toBe(false);
  expect(result.failures).toHaveLength(1);
  expect(result.failures[0]).toContain(finding.evidence);
  expect(result.failures[0]).not.toContain("observer text");
});

it("does not promote an inconclusive review without observed evidence", async () => {
  const { review, events } = await fixture([fail]);
  expect((await review(goal, [edit])).pass).toBe(false);
  expect(events.map(e => e.status)).toEqual(["inconclusive"]);
});

it.each(["deadline", "abort"] as const)("does not promote a review skipped by %s", async reason => {
  const { review, events, factory } = await fixture([pass], reason === "deadline" ? { deadline: { atMs: 0 } } : { signal: AbortSignal.abort() });
  expect((await review(goal, [edit])).pass).toBe(false);
  expect(factory).not.toHaveBeenCalled();
  expect(events.map(e => e.status)).toEqual(["skipped"]);
});

it.each([
  { path: "../outside-private.txt", before: null, after: "private added bytes\n" },
  { path: "assessment/removed-private.txt", before: "private deleted bytes\n", after: null },
] satisfies SwarmChange[])("withholds unsafe change $path and its bytes from the model", async unsafe => {
  const { review, prompts } = await fixture([pass], { graderPaths: ["assessment"] });
  await review(goal, [edit, unsafe]);
  const visible = prompts.join("\n");
  expect(visible).not.toContain(unsafe.path.split("/").pop());
  expect(visible).not.toContain((unsafe.before ?? unsafe.after)!.trim());
});
