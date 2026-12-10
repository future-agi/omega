import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** A case-insensitive test filesystem: `root` is the mount, `backing` holds the same entries under their stored names. */
export interface CaseFoldMount {
  readonly root: string;
  readonly backing: string;
  unmount(): Promise<void>;
}

export interface CaseFoldOptions {
  /** Also fold Unicode normalization (NFC and NFD spellings name one entry). */
  readonly normalize?: boolean;
  /** Paths relative to the mount root that report `ownerUid` as their owner. */
  readonly owned?: readonly string[];
  readonly ownerUid?: number;
}

const script = join(dirname(fileURLToPath(import.meta.url)), "case-fold-fs.fixture.py");
// A Python with mfusepy (libfuse3): the cifuse venv in the home directory, else python3 on PATH.
const venvPython = join(homedir(), "venvs", "cifuse", "bin", "python");
const python = existsSync(venvPython) ? venvPython : "python3";

/** The reason the FUSE fixture cannot run here, or undefined when it can. */
export function caseFoldUnavailable(): string | undefined {
  if (process.platform !== "linux") return "the case-folding fixture uses Linux FUSE";
  if (!existsSync("/dev/fuse")) return "/dev/fuse is missing";
  if (spawnSync("fusermount3", ["-V"]).status !== 0) return "fusermount3 is missing";
  if (spawnSync(python, ["-I", "-c", "import mfusepy"]).status !== 0) return `${python} cannot import mfusepy`;
  return undefined;
}

function mounted(path: string): boolean {
  try { return statSync(path).dev !== statSync(dirname(path)).dev; } catch { return false; }
}

async function exited(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, ms);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

/** Mount a fresh case-folding filesystem over an empty backing directory. */
export async function mountCaseFold(options: CaseFoldOptions = {}): Promise<CaseFoldMount> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "casefold-")));
  const backing = join(base, "backing"), root = join(base, "mnt");
  mkdirSync(backing);
  mkdirSync(root);
  const args = ["-I", script, backing, root, ...(options.normalize ? ["--normalize"] : []),
    ...(options.ownerUid === undefined ? [] : ["--owner-uid", String(options.ownerUid)]),
    ...(options.owned ?? []).flatMap((path) => ["--owned", path])];
  const child = spawn(python, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const deadline = Date.now() + 10_000;
  while (!mounted(root)) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill("SIGKILL");
      rmSync(base, { force: true, recursive: true });
      throw new Error(`case-folding mount failed: ${stderr.trim()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return {
    root,
    backing,
    async unmount() {
      if (mounted(root)) spawnSync("fusermount3", ["-u", "-z", root]);
      await exited(child, 5_000);
      rmSync(base, { force: true, recursive: true });
    },
  };
}
