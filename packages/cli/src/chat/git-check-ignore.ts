import { spawn } from "../own-programs.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";

/**
 * Best-effort check for git-ignored paths in `workspaceRoot` using `git check-ignore --stdin -z`.
 * Returns an empty set outside a git repository or on any git error so mention completion fails open.
 * Directory paths may be given with or without a trailing `/`; each is reported back as given.
 */
export async function gitCheckIgnoredPaths(
  workspaceRoot: string,
  relPaths: readonly string[],
): Promise<ReadonlySet<string>> {
  if (relPaths.length === 0) return new Set();
  return await new Promise<ReadonlySet<string>>((resolve) => {
    let settled = false;
    const finish = (result: ReadonlySet<string>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn("git", [...NO_GIT_PROGRAMS, "check-ignore", "--stdin", "-z"], {
        cwd: workspaceRoot,
        env: { ...process.env, ...NO_GIT_FETCH },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(new Set());
      }, 1500);
      timer.unref?.();
      child.stdout?.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      child.on("error", () => {
        clearTimeout(timer);
        finish(new Set());
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        // git check-ignore exits 0 when at least one path is ignored, 1 when none are ignored, 128 outside git.
        if (code !== 0) {
          finish(new Set());
          return;
        }
        const out = Buffer.concat(chunks).toString("utf8");
        const ignored = new Set(out.split("\0").filter((p) => p.length > 0));
        finish(ignored);
      });
      // Outside a git repository git ends without reading its input. Its exit code is the answer.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(`${relPaths.join("\0")}\0`);
    } catch {
      finish(new Set());
    }
  });
}

/** `entries` of workspace directory `dir` without the ones `.gitignore` excludes (all of them outside git). */
export async function withoutGitIgnoredEntries<T extends { readonly name: string }>(
  workspaceRoot: string,
  dir: string,
  entries: readonly T[],
): Promise<readonly T[]> {
  if (entries.length === 0) return entries;
  const normalizedDir = dir
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  const relPaths = entries.map((e) =>
    normalizedDir === "" || normalizedDir === "." ? e.name : `${normalizedDir}/${e.name}`,
  );
  const ignored = await gitCheckIgnoredPaths(workspaceRoot, relPaths);
  if (ignored.size === 0) return entries;
  return entries.filter((_entry, idx) => !ignored.has(relPaths[idx]!));
}
