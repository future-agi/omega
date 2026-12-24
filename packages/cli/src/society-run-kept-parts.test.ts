/**
 * `omega society run` when some parts of the plan fail: the finished parts run once, only the failed ones run again,
 * and a run that ends with parts open names them with the reason. The model is scripted.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";

import { societyCommand } from "./society-command.js";

const PARTS = Array.from({ length: 10 }, (_, index) => `part-${index + 1}`);
const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

/** Runs ten parts; `failures` says how often each named part fails before it is done. */
async function run(route: string, failures: Readonly<Record<string, number>>) {
  const plans: string[] = [];
  const members: string[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      const text = request.messages
        .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
        .join("\n");
      if (text.includes("Propose the specialist roster"))
        return { content: "analyst, writer, checker" };
      if (text.includes("planner for a society")) {
        plans.push(text);
        const [, owner] = /^- id=(\S+)/mu.exec(text) ?? [];
        const subtasks = PARTS.map((part, index) => ({
          id: `s${index + 1}`,
          objective: `explain ${part}`,
          role: "explore",
          owner,
          dependsOn: [],
          successCriterion: "explained",
        }));
        return {
          content: JSON.stringify({ mode: "society", rationale: "independent parts", subtasks }),
        };
      }
      const part = /Complete subtask \S+: explain (part-\d+)\b/u.exec(text)?.[1];
      // The lead writes the answer of the fixed route from what it is given.
      if (part === undefined)
        return { content: [...new Set(text.match(/ANSWER part-\d+\./gu))].join(" ") };
      const before = members.filter((one) => one === part).length;
      members.push(part);
      if (before < (failures[part] ?? 0)) throw new Error(`no source for ${part}`);
      return { content: `ANSWER ${part}.` };
    },
  };
  const home = await mkdtemp(path.join(tmpdir(), "omega-kept-parts-"));
  homes.push(home);
  await mkdir(path.join(home, ".omega"));
  let out = "";
  let err = "";
  const code = await societyCommand(
    ["run", "--goal", "Explain the ten parts", "--route", route, "--json"],
    {
      stdout: { write: (chunk: string) => (out += chunk) !== "" },
      stderr: { write: (chunk: string) => (err += chunk) !== "" },
      env: {
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_BRAIN_DIR: path.join(home, "brain"),
      },
      resolveModel: async () => ({ ok: true, provider }),
    },
  );
  const report = JSON.parse(out) as {
    deliverable: boolean;
    result: string;
    unfinished?: readonly { part: string; reason: string }[];
  };
  return { code, err, report, plans, members };
}

describe.each(["fixed", "tree"])("omega society run --route %s with failed parts", (route) => {
  it("runs only the failed parts again and delivers the whole answer", async () => {
    const { code, err, report, plans, members } = await run(route, { "part-2": 1, "part-7": 1 });
    expect({ code, err, deliverable: report.deliverable, plans: plans.length }).toEqual({
      code: 0,
      err: "",
      deliverable: true,
      plans: 1,
    });
    expect(members).toHaveLength(12);
    expect(members.slice(10).sort()).toEqual(["part-2", "part-7"]);
    for (const part of PARTS) expect(report.result.split(`ANSWER ${part}.`)).toHaveLength(2); // once
  }, 30_000);

  it("names exactly the parts that are still open, with the reason, and exits 1", async () => {
    const { code, err, report, members } = await run(route, {
      "part-1": 1,
      "part-2": 9,
      "part-4": 1,
      "part-7": 9,
      "part-9": 1,
    });
    expect(code).toBe(1);
    expect(members).toHaveLength(15);
    expect(report.unfinished).toEqual([
      { part: "explain part-2", reason: expect.stringContaining("no source for part-2") },
      { part: "explain part-7", reason: expect.stringContaining("no source for part-7") },
    ]);
    expect(err).toMatch(
      /^2 parts were not done: explain part-2 \(.*no source for part-2\); explain part-7 \(.*no source for part-7\)\.\n$/u,
    );
    for (const part of PARTS.filter((one) => one !== "part-2" && one !== "part-7"))
      expect(report.result).toContain(`ANSWER ${part}.`);
  }, 30_000);
});
