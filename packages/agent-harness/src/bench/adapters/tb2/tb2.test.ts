import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTb2Adapter, parseReward } from "./adapter.js";
import { parseTb2TaskToml } from "./task-toml.js";

// The real TB2 fixtures live outside the monorepo; skip the fixture-backed tests when the dir is
// absent (e.g. CI elsewhere) so those environments stay green.
const TB2_DIR = process.env["OMEGA_TB2_DIR"];
const HAS_TB2 = TB2_DIR !== undefined && existsSync(TB2_DIR);

function readTaskToml(taskId: string): string {
  return readFileSync(join(TB2_DIR!, taskId, "task.toml"), "utf8");
}

describe("parseTb2TaskToml (real fixtures)", () => {
  it.skipIf(!HAS_TB2)("parses chess-best-move exactly", () => {
    const meta = parseTb2TaskToml(readTaskToml("chess-best-move"));
    expect(meta.dockerImage).toBe("alexgshaw/chess-best-move:20251031");
    expect(meta.agentTimeoutSec).toBe(900);
    expect(meta.verifierTimeoutSec).toBe(900);
    expect(meta.difficulty).toBe("medium");
    expect(meta.category).toBe("games");
    expect(meta.name).toBe("terminal-bench/chess-best-move");
  });

  it.skipIf(!HAS_TB2)("parses financial-document-processor exactly", () => {
    const meta = parseTb2TaskToml(readTaskToml("financial-document-processor"));
    expect(meta.dockerImage).toBe("alexgshaw/financial-document-processor:20251031");
    expect(meta.agentTimeoutSec).toBe(1200);
    expect(meta.verifierTimeoutSec).toBe(1200);
    expect(meta.difficulty).toBe("medium");
    expect(meta.category).toBe("data-processing");
  });
});

describe("parseTb2TaskToml (synthetic edge cases)", () => {
  it("disambiguates agent vs verifier timeout by section", () => {
    const meta = parseTb2TaskToml(
      ["[verifier]", "timeout_sec = 111.0", "", "[agent]", "timeout_sec = 222.0"].join("\n")
    );
    expect(meta.verifierTimeoutSec).toBe(111);
    expect(meta.agentTimeoutSec).toBe(222);
  });

  it("skips [[task.authors]] tables and honors comments", () => {
    const meta = parseTb2TaskToml(
      [
        "[task]",
        'name = "demo" # trailing comment',
        "[[task.authors]]",
        'name = "Someone"', // must NOT overwrite task.name
        'email = "x@y.z"',
        "[environment]",
        'docker_image = "img:1"'
      ].join("\n")
    );
    expect(meta.name).toBe("demo");
    expect(meta.dockerImage).toBe("img:1");
  });

  it("returns undefined for missing keys and never throws on junk lines", () => {
    expect(() => parseTb2TaskToml("this is not toml\n= = =\n[[[")).not.toThrow();
    const meta = parseTb2TaskToml("garbage line\n[unknown]\nfoo = 1");
    expect(meta.dockerImage).toBeUndefined();
    expect(meta.agentTimeoutSec).toBeUndefined();
  });
});

describe("createTb2Adapter.listTasks (real dir)", () => {
  it.skipIf(!HAS_TB2)("lists the full task set with populated descriptors", async () => {
    const adapter = createTb2Adapter();
    const tasks = await adapter.listTasks();
    // Don't hardcode a brittle exact count; the fixture set is ~89.
    expect(tasks.length).toBeGreaterThanOrEqual(80);
    for (const task of tasks) {
      expect(task.id).toBeTruthy();
      expect(task.timeoutMs).toBeGreaterThan(0);
      expect(typeof task.meta?.["dockerImage"]).toBe("string");
      expect(typeof task.meta?.["taskDir"]).toBe("string");
    }
  });

  it.skipIf(!HAS_TB2)("honors taskIds and limit filters", async () => {
    const adapter = createTb2Adapter();
    const filtered = await adapter.listTasks({ taskIds: ["chess-best-move", "financial-document-processor"] });
    expect(filtered.map((t) => t.id).sort()).toEqual(["chess-best-move", "financial-document-processor"]);

    const limited = await adapter.listTasks({ limit: 3 });
    expect(limited.length).toBe(3);
  });

  it("throws a clear error naming the env var when the dir is absent", async () => {
    const adapter = createTb2Adapter();
    await expect(adapter.listTasks({ datasetPath: "/no/such/tb2/dir/xyz" })).rejects.toThrow(/OMEGA_TB2_DIR/);
  });
});

describe("parseReward (pure)", () => {
  it("passes on 1 and 1.0", () => {
    expect(parseReward("1")).toMatchObject({ pass: true, grader: "tb2-reward-txt" });
    expect(parseReward("1.0")).toMatchObject({ pass: true, grader: "tb2-reward-txt" });
    expect(parseReward("1\n")).toMatchObject({ pass: true, grader: "tb2-reward-txt" });
    expect(parseReward("0.995")).toMatchObject({ pass: true, grader: "tb2-reward-txt" });
  });

  it("fails on 0 and partial rewards with a reason (still a legible reward)", () => {
    expect(parseReward("0")).toMatchObject({ pass: false, grader: "tb2-reward-txt", reason: "verifier reward 0" });
    expect(parseReward("0.5")).toMatchObject({ pass: false, grader: "tb2-reward-txt" });
  });

  it("treats empty and non-numeric content as a verifier error, never a pass", () => {
    expect(parseReward("")).toMatchObject({ pass: false, grader: "tb2-verifier-error" });
    expect(parseReward("   ")).toMatchObject({ pass: false, grader: "tb2-verifier-error" });
    expect(parseReward("garbage")).toMatchObject({ pass: false, grader: "tb2-verifier-error" });
  });
});
