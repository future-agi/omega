/**
 * Code merge-back (`omega-code-merge-back/v0`).
 *
 * The loop that lets a remote team forge real CODE and have it land in the canonical repo on the
 * source-of-truth machine — WITHOUT trusting it. A forged artifact (files + the command that proves it
 * works) is applied in an ISOLATED workspace, its verify command is run there, and the files are promoted
 * into the canonical tree ONLY if verification passes. This is the "harvest → verify → merge" loop, and it
 * is FAIL-CLOSED: no verify command, a failed verify, a thrown error, or a missing fitness bar ⇒ the code
 * is NOT merged. Nothing reaches the source of truth unless it executed and passed.
 *
 * Mirrors the anti-theater standard used across the framework (a piece is real only if a test EXECUTES it)
 * and feeds the existing patch release-gate state machine (`omega-code-worker-patch-release-gate`) as the
 * "merged" transition's evidence. Transport/fs-agnostic via an injected `MergeBackEnvironment` (pure +
 * testable in-memory); `createLocalMergeBackEnvironment` is the real fs + subprocess implementation.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const OMEGA_CODE_MERGE_BACK_PROTOCOL = "omega-code-merge-back/v0" as const;

export interface ForgedCodeFile {
  /** Repo-relative path the file should occupy in the canonical tree. */
  readonly path: string;
  readonly content: string;
}

/** A code artifact a team forged for a (sub-)goal, offered for merge into the source-of-truth repo. */
export interface ForgedCodeArtifact {
  readonly id: string;
  readonly sourceTeamId: string;
  readonly goalId: string;
  readonly files: readonly ForgedCodeFile[];
  /** The command that MUST exit 0 (in the isolated workspace) for the artifact to be merge-eligible. */
  readonly verifyCommand: string;
  readonly claimedFitness?: number;
  readonly description?: string;
}

/** The isolated apply→verify→promote substrate. Injected so the gate is pure + testable without fs/network. */
export interface MergeBackEnvironment {
  /** Create an isolated workspace for this artifact; return its handle (a dir path for the local env). */
  prepareWorkspace(artifactId: string): Promise<string> | string;
  /** Write a forged file into the workspace at `path`. */
  writeFile(workspace: string, path: string, content: string): Promise<void> | void;
  /** Run the verify command in the workspace; ok=true iff it succeeded (exit 0). Must not throw. */
  run(workspace: string, command: string): Promise<{ ok: boolean; output: string }> | { ok: boolean; output: string };
  /** Promote the (verified) files into the CANONICAL tree. Returns the canonical paths written. */
  promote(workspace: string, files: readonly ForgedCodeFile[]): Promise<string[]> | string[];
  cleanup(workspace: string): Promise<void> | void;
}

export interface MergeBackOptions {
  /** Reject if `claimedFitness` is below this (default: no fitness gate — verification alone gates). */
  readonly minFitness?: number;
  /** Require a non-empty verify command (default true — an unverifiable artifact is rejected, fail-closed). */
  readonly requireVerifyCommand?: boolean;
}

export interface MergeBackResult {
  readonly protocol: typeof OMEGA_CODE_MERGE_BACK_PROTOCOL;
  readonly artifactId: string;
  readonly sourceTeamId: string;
  readonly goalId: string;
  readonly merged: boolean;
  readonly verifyPassed: boolean;
  readonly reason: string;
  readonly filesWritten: readonly string[];
  readonly verifyOutput?: string;
}

/** A merge-back path must be a non-empty relative path with no `..` segment, no NUL and no absolute/drive root. */
export function isSafeRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) return false;
  if (path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:/.test(path)) return false;
  const segments = path.split(/[\\/]/).filter((s) => s !== "" && s !== ".");
  if (segments.length === 0) return false;
  return !segments.includes("..");
}

/** Resolve `path` under `root`, throwing if the result leaves `root` (defence in depth for the local env). */
function resolveUnder(root: string, path: string): string {
  const dest = resolve(root, path);
  const rel = relative(root, dest);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path ${JSON.stringify(path)} escapes ${root}`);
  return dest;
}

/**
 * Verify a forged code artifact in isolation and merge it into the canonical tree ONLY if it passes.
 * Fail-closed in every failure mode (no files / no verify command / verify fails / fitness below bar /
 * any thrown error ⇒ not merged). Never throws.
 */
export async function mergeBackForgedCode(
  artifact: ForgedCodeArtifact,
  env: MergeBackEnvironment,
  opts: MergeBackOptions = {}
): Promise<MergeBackResult> {
  const base = {
    protocol: OMEGA_CODE_MERGE_BACK_PROTOCOL,
    artifactId: artifact.id,
    sourceTeamId: artifact.sourceTeamId,
    goalId: artifact.goalId
  } as const;
  const reject = (reason: string, verifyPassed = false, verifyOutput?: string): MergeBackResult => ({
    ...base,
    merged: false,
    verifyPassed,
    reason,
    filesWritten: [],
    ...(verifyOutput !== undefined ? { verifyOutput } : {})
  });

  if (!artifact.files || artifact.files.length === 0) return reject("artifact has no files");
  for (const f of artifact.files) {
    if (!isSafeRelativePath(f.path)) return reject(`unsafe path ${JSON.stringify(f.path)} — must be a plain relative path with no '..' (fail-closed)`);
  }
  const requireVerify = opts.requireVerifyCommand ?? true;
  if (requireVerify && (!artifact.verifyCommand || artifact.verifyCommand.trim().length === 0)) {
    return reject("no verify command — unverifiable code is never merged (fail-closed)");
  }
  if (opts.minFitness !== undefined) {
    // NaN compares false with everything, so a non-finite number on EITHER side must be rejected explicitly.
    if (!Number.isFinite(opts.minFitness)) return reject(`merge bar ${opts.minFitness} is not a finite number (fail-closed)`);
    const claimed = artifact.claimedFitness;
    if (claimed === undefined || !Number.isFinite(claimed)) {
      return reject(`claimed fitness ${claimed ?? "none"} is missing or not finite — cannot meet merge bar ${opts.minFitness} (fail-closed)`);
    }
    if (claimed < opts.minFitness) return reject(`claimed fitness ${claimed} below merge bar ${opts.minFitness}`);
  }

  let workspace: string | undefined;
  try {
    workspace = await env.prepareWorkspace(artifact.id);
    for (const f of artifact.files) await env.writeFile(workspace, f.path, f.content);

    if (artifact.verifyCommand && artifact.verifyCommand.trim().length > 0) {
      const verify = await env.run(workspace, artifact.verifyCommand);
      if (!verify.ok) return reject("verification failed — not merged (fail-closed)", false, verify.output);
      const written = await env.promote(workspace, artifact.files);
      return { ...base, merged: true, verifyPassed: true, reason: "verified + merged to canonical", filesWritten: written, verifyOutput: verify.output };
    }
    // requireVerify=false + no command: promote without proof (caller explicitly opted out of the gate).
    const written = await env.promote(workspace, artifact.files);
    return { ...base, merged: true, verifyPassed: false, reason: "merged without verification (gate disabled by caller)", filesWritten: written };
  } catch (err) {
    return reject(`merge-back error (fail-closed): ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (workspace !== undefined) {
      try {
        await env.cleanup(workspace);
      } catch {
        /* cleanup is best-effort */
      }
    }
  }
}

export interface LocalMergeBackEnvironmentOptions {
  /** The canonical repo root that verified files are promoted INTO (the source-of-truth machine). */
  readonly canonicalRoot: string;
  /** Per-verify-command timeout. Default 120000ms. */
  readonly runTimeoutMs?: number;
  /** Where isolated workspaces are created. Default os.tmpdir(). */
  readonly tmpRoot?: string;
  /** If set, the workspace is seeded with a copy of canonicalRoot first (for repo-integrated patches). */
  readonly seedFromCanonical?: boolean;
}

/** Real fs + subprocess implementation: temp-dir workspace, shell verify, copy-into-canonical promote. */
export function createLocalMergeBackEnvironment(options: LocalMergeBackEnvironmentOptions): MergeBackEnvironment {
  const canonicalRoot = resolve(options.canonicalRoot);
  const timeout = options.runTimeoutMs ?? 120_000;
  const tmpBase = options.tmpRoot ?? tmpdir();
  return {
    prepareWorkspace(artifactId: string): string {
      mkdirSync(tmpBase, { recursive: true });
      const ws = mkdtempSync(join(tmpBase, `omega-mergeback-${artifactId.replace(/[^a-zA-Z0-9_-]/g, "_")}-`));
      if (options.seedFromCanonical) cpSync(canonicalRoot, ws, { recursive: true });
      return ws;
    },
    writeFile(workspace: string, path: string, content: string): void {
      const dest = resolveUnder(workspace, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    },
    run(workspace: string, command: string): { ok: boolean; output: string } {
      const env: NodeJS.ProcessEnv = {};
      for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM"]) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      try {
        const output = execFileSync("bash", ["-c", command], {
          cwd: workspace,
          timeout,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"]
        });
        return { ok: true, output: textStart(String(output), 8_000) };
      } catch (err) {
        const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
        const out = `${e.stdout ? String(e.stdout) : ""}${e.stderr ? String(e.stderr) : ""}` || e.message || "verify failed";
        return { ok: false, output: textStart(out, 8_000) };
      }
    },
    promote(workspace: string, files: readonly ForgedCodeFile[]): string[] {
      const written: string[] = [];
      for (const f of files) {
        const src = resolveUnder(workspace, f.path);
        const dest = resolveUnder(canonicalRoot, f.path);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(src, dest);
        written.push(dest);
      }
      return written;
    },
    cleanup(workspace: string): void {
      rmSync(workspace, { recursive: true, force: true });
    }
  };
}
import { textStart } from "./society-text-cut.js";
