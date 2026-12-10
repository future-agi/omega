/**
 * Phase D / D1 — the canonical machine-local SHARED BRAIN directory resolver.
 *
 * One durable brain on the laptop that EVERY society-chat session (10–100 terminals) opens, so they recall +
 * contribute to the same learnings — "focus local, learn global." This resolver is the single source of truth
 * for WHERE that brain lives; the stores (Phase D2) are opened against it.
 *
 * Precedence (most explicit first):
 *   1. `--solo`            → a PRIVATE, isolated brain (this session neither learns from nor pollutes the
 *                            machine brain). Lives under the workspace so it's still durable for that project.
 *   2. `--brain-dir <p>`   → an explicit shared brain dir (e.g. point chat + fleet at one custom location).
 *   3. `OMEGA_BRAIN_DIR`   → same, via env (handy for the fleet / CI).
 *   4. default             → `~/.omega/brain` (honors `OMEGA_HOME`), the canonical machine-wide shared brain.
 *
 * No UI imports — this is a pure path resolver (no I/O), unit-testable.
 */
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { hasFlag, valueAfter } from "../chat/utils.js";

export interface BrainDirResolution {
  /** Absolute path to the brain directory (not created here — the store layer mkdir's it). */
  readonly dir: string;
  /** true = the machine-wide shared brain (cross-session learning); false = a private/solo brain. */
  readonly shared: boolean;
  /** Which rule resolved the dir (for honest telemetry / the HUD). */
  readonly source: "solo" | "flag" | "env" | "default";
}

export interface ResolveBrainDirOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Where a `--solo` brain is rooted (defaults to cwd). */
  readonly workspaceRoot?: string;
}

export function resolveBrainDir(args: readonly string[], opts: ResolveBrainDirOptions = {}): BrainDirResolution {
  const env = opts.env ?? process.env;

  // 1. --solo wins outright: an explicit request for isolation must never touch the machine brain.
  if (hasFlag(args, "--solo")) {
    const root = opts.workspaceRoot ?? process.cwd();
    return { dir: path.join(root, ".omega", "brain-solo"), shared: false, source: "solo" };
  }

  // 2. Explicit shared dir via flag.
  const flag = valueAfter(args, "--brain-dir");
  if (flag !== undefined && flag.trim().length > 0) {
    return { dir: path.resolve(flag.trim()), shared: true, source: "flag" };
  }

  // 3. Explicit shared dir via env.
  const envDir = env.OMEGA_BRAIN_DIR?.trim();
  if (envDir !== undefined && envDir.length > 0) {
    return { dir: path.resolve(envDir), shared: true, source: "env" };
  }

  // 4. The canonical machine-wide shared brain under the Omega home (~/.omega/brain, honors OMEGA_HOME).
  return { dir: path.join(connectHomeDir(env), "brain"), shared: true, source: "default" };
}
