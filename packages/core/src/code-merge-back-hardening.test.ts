import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLocalMergeBackEnvironment, mergeBackForgedCode, type ForgedCodeArtifact, type MergeBackEnvironment } from "./code-merge-back.js";

const root = mkdtempSync(join(tmpdir(), "omega-mb-hard-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const art = (path: string, over: Partial<ForgedCodeArtifact> = {}): ForgedCodeArtifact => ({
  id: "t", sourceTeamId: "s", goalId: "g", files: [{ path, content: "x" }], verifyCommand: "true", ...over
});

/** An environment that records every call, to prove a bad path is rejected BEFORE any env.* call. */
function spyEnv(): MergeBackEnvironment & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    prepareWorkspace() { calls.push("prepare"); return "ws"; },
    writeFile() { calls.push("write"); },
    run() { calls.push("run"); return { ok: true, output: "" }; },
    promote() { calls.push("promote"); return []; },
    cleanup() { calls.push("cleanup"); }
  };
}

const BAD_PATHS = ["../x", "a/../../x", "a/../b", "/etc/passwd", "", ".", "./", "a\0b", "a/./..", "C:\\x\\..\\..\\y"];

describe("mergeBackForgedCode path validation (fail-closed)", () => {
  it.each(BAD_PATHS)("rejects %j before any environment call", async (p) => {
    const env = spyEnv();
    const res = await mergeBackForgedCode(art(p), env);
    expect(res.merged).toBe(false);
    expect(res.reason).toMatch(/unsafe path/);
    expect(env.calls).toEqual([]);
  });

  it("one bad path among good ones rejects the whole artifact", async () => {
    const env = spyEnv();
    const res = await mergeBackForgedCode({ ...art("ok.txt"), files: [{ path: "ok.txt", content: "" }, { path: "../evil", content: "" }] }, env);
    expect(res.merged).toBe(false);
    expect(env.calls).toEqual([]);
  });

  it("accepts ordinary nested paths and names containing dots", async () => {
    const env = spyEnv();
    const res = await mergeBackForgedCode(art("a/b/c..d/.hidden.txt"), env);
    expect(res.merged).toBe(true);
  });

  it("REAL: traversal with a FAILING verify writes nothing outside the workspace", async () => {
    const tmpRoot = join(root, "tmp1");
    const canon = join(root, "canon1");
    const env = createLocalMergeBackEnvironment({ canonicalRoot: canon, tmpRoot });
    const res = await mergeBackForgedCode(art("../../outside-ws.txt", { verifyCommand: "false" }), env);
    expect(res.merged).toBe(false);
    expect(existsSync(join(root, "outside-ws.txt"))).toBe(false);
    expect(existsSync(join(tmpRoot, "..", "outside-ws.txt"))).toBe(false);
  });

  it("REAL: traversal with a PASSING verify promotes nothing outside canonicalRoot", async () => {
    const canon = join(root, "deep", "canon2");
    const env = createLocalMergeBackEnvironment({ canonicalRoot: canon, tmpRoot: join(root, "tmp2") });
    const res = await mergeBackForgedCode(art("../../../escaped-canon.txt"), env);
    expect(res.merged).toBe(false);
    expect(res.filesWritten).toEqual([]);
    expect(existsSync(join(root, "escaped-canon.txt"))).toBe(false);
    expect(existsSync(join(root, "deep", "escaped-canon.txt"))).toBe(false);
  });

  it("REAL defence in depth: the local environment itself refuses an escaping path", () => {
    const env = createLocalMergeBackEnvironment({ canonicalRoot: join(root, "canon3"), tmpRoot: join(root, "tmp3") });
    const ws = env.prepareWorkspace("d") as string;
    expect(() => env.writeFile(ws, "../../direct.txt", "x")).toThrow(/escapes/);
    expect(() => env.promote(ws, [{ path: "../../direct.txt", content: "x" }])).toThrow(/escapes/);
    expect(existsSync(join(root, "direct.txt"))).toBe(false);
  });
});

describe("mergeBackForgedCode fitness gate with non-finite numbers (fail-closed)", () => {
  it.each([
    ["NaN claimed", Number.NaN, 0.9],
    ["Infinity claimed", Infinity, 0.9],
    ["-Infinity claimed", -Infinity, 0.9],
    ["missing claimed", undefined, 0.9],
    ["NaN bar", 0.1, Number.NaN],
    ["Infinity bar", 0.1, Infinity]
  ])("%s does not merge", async (_n, claimed, bar) => {
    const env = spyEnv();
    const res = await mergeBackForgedCode(art("f.txt", claimed === undefined ? {} : { claimedFitness: claimed }), env, { minFitness: bar });
    expect(res.merged).toBe(false);
    expect(env.calls).toEqual([]);
  });

  it("a finite claim at or above the bar still merges", async () => {
    const res = await mergeBackForgedCode(art("f.txt", { claimedFitness: 0.9 }), spyEnv(), { minFitness: 0.9 });
    expect(res.merged).toBe(true);
  });
});
