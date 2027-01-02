import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AtifStep, AtifTrajectory } from "./atif-trajectory.js";
import {
  claimTrajectoryOut,
  createTrajectoryOut,
  requestTrajectoryOut,
  runChatWithTrajectoryOut,
  takeTrajectoryOutFlag,
  type TrajectoryOutDocument,
} from "./trajectory-out.js";

const at = "2026-01-01T00:00:00.000Z";
const user = (step_id: number, message: string): AtifStep => ({
  step_id,
  timestamp: at,
  source: "user",
  message,
});

describe("trajectory-out", () => {
  let folder: string;
  let file: string;
  let steps: AtifStep[];
  let said: string[];
  let secret: string;
  const read = (): TrajectoryOutDocument => JSON.parse(readFileSync(file, "utf8"));
  const start = (path = file) =>
    createTrajectoryOut({
      path,
      build: (): AtifTrajectory => ({
        schema_version: "ATIF-v1.8",
        session_id: "session-1",
        agent: {
          name: "omega",
          version: "1.0.0",
          model_name: "own-model",
          tool_definitions: [
            { type: "function", function: { name: "look", description: `uses ${secret}` } },
          ],
          extra: { license: "x", reasoning_effort: "high" },
        },
        steps,
        final_metrics: { total_steps: steps.length },
        extra: { license: "x", run_id: "run-1" },
      }),
      scrub: (text) => text.replaceAll(secret, "[hidden]"),
      stderr: (text) => void said.push(text),
    });

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "omega-trajectory-out-"));
    file = join(folder, "deep", "run.json");
    steps = [];
    said = [];
    secret = "not-a-real-value-123";
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("takes the flag in both forms, before -- only, and needs a value", () => {
    expect(takeTrajectoryOutFlag(["--trajectory-out", "a.json", "hi"])).toEqual({
      args: ["hi"],
      path: "a.json",
    });
    expect(takeTrajectoryOutFlag(["--json", "--trajectory-out=a.json"])).toEqual({
      args: ["--json"],
      path: "a.json",
    });
    const prompt = ["--", "--trajectory-out", "x"];
    expect(takeTrajectoryOutFlag(prompt)).toEqual({ args: prompt });
    for (const args of [
      ["--trajectory-out"],
      ["--trajectory-out="],
      ["--trajectory-out", "--json"],
    ]) {
      expect(takeTrajectoryOutFlag(args).refusal).toContain("needs a file");
    }
  });

  it("hands the file to one recorder: the flag before the variable", async () => {
    expect(requestTrajectoryOut({ OMEGA_TRAJECTORY_OUT: "b.json" })).toBe(resolve("b.json"));
    expect(claimTrajectoryOut()).toBe(resolve("b.json"));
    expect(claimTrajectoryOut()).toBeUndefined();
    const code = await runChatWithTrajectoryOut(
      ["--trajectory-out", "a.json", "hi"],
      async (args) => {
        expect(args).toEqual(["hi"]);
        expect(requestTrajectoryOut({ OMEGA_TRAJECTORY_OUT: "b.json" })).toBe(resolve("a.json"));
        expect(claimTrajectoryOut()).toBe(resolve("a.json"));
        return 0;
      },
    );
    expect(code).toBe(0);
    expect(requestTrajectoryOut({})).toBeUndefined();
  });

  it("says so when the chat that ran records nothing", async () => {
    const write = (text: string) => void said.push(text);
    expect(
      await runChatWithTrajectoryOut(["--trajectory-out", "a.json"], async () => 0, write),
    ).toBe(0);
    expect(said.join("")).toContain("wrote no file");
    expect(await runChatWithTrajectoryOut(["--trajectory-out"], async () => 0, write)).toBe(2);
  });

  it("puts the system prompt before its turn, once while it stays the same", () => {
    const out = start();
    const agent: AtifStep = {
      step_id: 2,
      timestamp: at,
      source: "agent",
      model_name: "own-model",
      message: "hello",
    };
    steps.push(user(1, "one"));
    out.beginTurn(steps[0]!);
    expect(out.wantsRequest()).toBe(true);
    out.request("own-route", "Be brief.");
    expect(out.wantsRequest()).toBe(false);
    steps.push(agent);
    out.modelReplied(agent);
    out.endTurn(undefined, undefined);
    steps.push(user(3, "two"));
    out.beginTurn(steps[2]!);
    out.request("own-route", "Be brief.");
    steps.push(user(4, "three"));
    out.beginTurn(steps[3]!);
    out.request("own-route", "Be long.");
    const document = out.document();
    expect(document.steps.map((step) => [step.step_id, step.source, step.message])).toEqual([
      [1, "system", "Be brief."],
      [2, "user", "one"],
      [3, "agent", "hello"],
      [4, "user", "two"],
      [5, "system", "Be long."],
      [6, "user", "three"],
    ]);
    expect(document.steps[2]!.llm_call_count).toBe(1);
    expect(document.schema_version).toBe("ATIF-v1.7");
    expect(document.final_metrics.total_steps).toBe(6);
    expect(document.agent.extra).toEqual({ provider_id: "own-route", reasoning_effort: "high" });
    expect(document.extra).toEqual({ run_id: "run-1", run_status: "running" });
    out.dispose();
  });

  it("writes the last state on process exit, as interrupted, and no temporary file stays", () => {
    const before = process.listeners("exit");
    const out = start();
    const onExit = process.listeners("exit").find((listener) => !before.includes(listener))!;
    steps.push(user(1, "one"));
    out.beginTurn(steps[0]!);
    out.changed();
    expect(read().extra["run_status"]).toBe("running");
    steps.push(user(2, "not written yet"));
    out.changed();
    expect(read().steps).toHaveLength(1);
    onExit(143);
    expect(read().steps).toHaveLength(2);
    expect(read().extra["run_status"]).toBe("interrupted");
    expect(readdirSync(join(folder, "deep"))).toEqual(["run.json"]);
    out.dispose();
    expect(process.listeners("exit")).toEqual(before);
  });

  it("keeps how a turn ended", () => {
    const out = start();
    steps.push(user(1, "one"));
    out.beginTurn(steps[0]!);
    out.endTurn("failed", `refused ${secret}`);
    expect(read().extra).toEqual({
      run_id: "run-1",
      run_status: "failed",
      error: "refused [hidden]",
    });
    out.dispose();
  });

  it("the last write hides a secret that became known after its step, and keeps ids", () => {
    const known = secret;
    secret = "nothing-known-yet";
    const out = start();
    steps.push(user(1, `key ${known}`), {
      step_id: 2,
      timestamp: at,
      source: "agent",
      model_name: "own-model",
      message: known,
      reasoning_content: known,
      tool_calls: [
        {
          tool_call_id: "call-1",
          function_name: "look",
          arguments: { deep: [{ key: known }], n: 1 },
        },
      ],
      observation: { results: [{ source_call_id: "call-1", content: `got ${known}` }] },
    });
    secret = known;
    out.flush();
    expect(readFileSync(file, "utf8")).not.toContain(known);
    const [, step] = read().steps;
    expect(step!.tool_calls![0]!.arguments).toEqual({ deep: [{ key: "[hidden]" }], n: 1 });
    expect(step!.observation!.results[0]!.source_call_id).toBe(step!.tool_calls![0]!.tool_call_id);
    out.dispose();
  });

  it("a file that cannot be written gets one line and never throws", () => {
    mkdirSync(file, { recursive: true });
    const out = start();
    steps.push(user(1, "one"));
    out.flush();
    out.flush();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("could not be written");
    expect(readdirSync(join(folder, "deep"))).toEqual(["run.json"]);
    out.dispose();
  });
});
