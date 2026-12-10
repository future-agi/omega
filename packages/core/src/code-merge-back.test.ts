import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createLocalMergeBackEnvironment,
  mergeBackForgedCode,
  type ForgedCodeArtifact,
  type MergeBackEnvironment
} from "./code-merge-back.js";

// In-memory environment: a configurable verifier + a "canonical" store, so we can assert exactly what
// got promoted (and that nothing does when verification fails) without touching the filesystem.
function memEnv(verify: (files: Map<string, string>) => boolean): MergeBackEnvironment & {
  canonical: Map<string, string>;
  cleaned: number;
} {
  const canonical = new Map<string, string>();
  const workspaces = new Map<string, Map<string, string>>();
  let cleaned = 0;
  return {
    canonical,
    get cleaned() { return cleaned; },
    prepareWorkspace(id: string) { const ws = `ws:${id}`; workspaces.set(ws, new Map()); return ws; },
    writeFile(ws: string, path: string, content: string) { workspaces.get(ws)!.set(path, content); },
    run(ws: string) { return { ok: verify(workspaces.get(ws)!), output: "verify ran" }; },
    promote(ws: string, files) {
      const w = workspaces.get(ws)!;
      const written: string[] = [];
      for (const f of files) { canonical.set(f.path, w.get(f.path)!); written.push(`canonical/${f.path}`); }
      return written;
    },
    cleanup() { cleaned += 1; }
  };
}

const artifact = (over: Partial<ForgedCodeArtifact> = {}): ForgedCodeArtifact => ({
  id: "art-1",
  sourceTeamId: "team-a",
  goalId: "sub-goal-1",
  files: [{ path: "tools/forged.txt", content: "FORGED" }],
  verifyCommand: "true",
  ...over
});

describe("mergeBackForgedCode (verify-gated promotion to the source of truth)", () => {
  it("merges code into canonical ONLY after its verify command passes", async () => {
    const env = memEnv(() => true);
    const res = await mergeBackForgedCode(artifact(), env);
    expect(res.merged).toBe(true);
    expect(res.verifyPassed).toBe(true);
    expect(env.canonical.get("tools/forged.txt")).toBe("FORGED");
    expect(res.filesWritten).toHaveLength(1);
    expect(env.cleaned).toBe(1); // workspace always cleaned
  });

  it("FAIL-CLOSED: a failed verify does not promote anything", async () => {
    const env = memEnv(() => false);
    const res = await mergeBackForgedCode(artifact(), env);
    expect(res.merged).toBe(false);
    expect(res.verifyPassed).toBe(false);
    expect(env.canonical.size).toBe(0); // nothing reached canonical
    expect(env.cleaned).toBe(1);
  });

  it("FAIL-CLOSED: an artifact with no verify command is rejected (unverifiable code never merges)", async () => {
    const env = memEnv(() => true);
    const res = await mergeBackForgedCode(artifact({ verifyCommand: "" }), env);
    expect(res.merged).toBe(false);
    expect(res.reason).toMatch(/no verify command/);
    expect(env.canonical.size).toBe(0);
  });

  it("rejects artifacts below the fitness bar", async () => {
    const env = memEnv(() => true);
    const res = await mergeBackForgedCode(artifact({ claimedFitness: 0.3 }), env, { minFitness: 0.8 });
    expect(res.merged).toBe(false);
    expect(res.reason).toMatch(/below merge bar/);
  });

  it("FAIL-CLOSED: a thrown environment error does not merge and never throws out", async () => {
    const env = memEnv(() => true);
    const boom: MergeBackEnvironment = { ...env, run() { throw new Error("verifier exploded"); } };
    const res = await mergeBackForgedCode(artifact(), boom);
    expect(res.merged).toBe(false);
    expect(res.reason).toMatch(/merge-back error/);
  });

  // ---- REAL fs + subprocess proof: actually runs a command and writes to a canonical dir ----
  const tmpCanonical = mkdtempSync(join(tmpdir(), "omega-canonical-"));
  afterAll(() => rmSync(tmpCanonical, { recursive: true, force: true }));

  it("REAL: a forged file whose `node` verify exits 0 is executed and lands in the canonical tree", async () => {
    const env = createLocalMergeBackEnvironment({ canonicalRoot: tmpCanonical });
    const res = await mergeBackForgedCode(
      {
        id: "real-ok",
        sourceTeamId: "team-x",
        goalId: "g",
        files: [{ path: "forged/hello.mjs", content: "if (40 + 2 !== 42) process.exit(1); console.log('ok');\n" }],
        verifyCommand: "node forged/hello.mjs"
      },
      env
    );
    expect(res.merged).toBe(true);
    expect(res.verifyPassed).toBe(true);
    expect(existsSync(join(tmpCanonical, "forged/hello.mjs"))).toBe(true);
    expect(readFileSync(join(tmpCanonical, "forged/hello.mjs"), "utf8")).toContain("console.log('ok')");
  });

  it("REAL + FAIL-CLOSED: a forged file whose verify exits non-zero never reaches the canonical tree", async () => {
    const env = createLocalMergeBackEnvironment({ canonicalRoot: tmpCanonical });
    const res = await mergeBackForgedCode(
      {
        id: "real-bad",
        sourceTeamId: "team-x",
        goalId: "g",
        files: [{ path: "forged/broken.mjs", content: "process.exit(1);\n" }],
        verifyCommand: "node forged/broken.mjs"
      },
      env
    );
    expect(res.merged).toBe(false);
    expect(res.verifyPassed).toBe(false);
    expect(existsSync(join(tmpCanonical, "forged/broken.mjs"))).toBe(false); // fail-closed: not promoted
  });
});
