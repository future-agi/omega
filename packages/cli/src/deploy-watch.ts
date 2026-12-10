import { watch as watchDirectory } from "node:fs";
import path from "node:path";
import { ownField } from "./own-fields.js";

export interface WatchDeployResult {
  readonly ok: boolean;
  readonly confirmationRequired?: true;
  readonly url?: string;
  readonly revision?: number | string;
  /** A safe, user-facing result line; never include secret values. */
  readonly message?: string;
}

export interface WatchLocalDeployOptions {
  readonly projectDir: string;
  readonly deploy: () => Promise<WatchDeployResult>;
  readonly watch?: (dir: string, onChange: (relPath: string) => void) => { close(): void };
  readonly debounceMs?: number;
  readonly io: { readonly print: (line: string) => void; readonly printError: (line: string) => void };
  readonly signal: AbortSignal;
}

function normalizedPath(relPath: string): string {
  return path.posix.normalize(relPath.replace(/\\/g, "/"));
}

/** Generated local state is not source. bundleProject returns bytes; it does not generate dist/. */
export function ignoredPath(relPath: string): boolean {
  const relative = normalizedPath(relPath);
  if (relPath === "" || path.posix.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || relative === ".." || relative.startsWith("../")) return true;
  return relative.split("/").some((part) =>
    part === ".git" || part === "node_modules" || part === ".omega" || part === ".DS_Store" ||
    part === "4913" || part.startsWith(".#") || part.endsWith(".swp") || part.endsWith("~")
  );
}

/** Filenames and result text must stay on one terminal line, even when a filename contains controls. */
function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Deploy once, then debounce changes and serialize redeploys. Aborting never interrupts a cutover. */
export async function watchLocalDeploy(options: WatchLocalDeployOptions): Promise<number> {
  const { deploy, io, signal } = options;
  if (signal.aborted) return 0;
  let currentUrl: string | undefined;
  let currentRevision: number | string | undefined;

  const deploySafely = async (): Promise<WatchDeployResult> => {
    try { return await deploy(); }
    // Callers can return a safe message; arbitrary thrown diagnostics may contain environment values.
    catch { return { ok: false, message: "watch: deploy failed" }; }
  };
  // Own-field reads (check:no-proto-reads): a polluted Object.prototype must never supply a result's URL or revision.
  const report = (result: WatchDeployResult): boolean => {
    const message = ownField(result, "message");
    if (ownField(result, "ok") !== true) { io.printError(oneLine(message ?? "watch: deploy failed")); return false; }
    const url = ownField(result, "url");
    if (url !== undefined) {
      if (currentUrl !== undefined && url !== currentUrl) {
        io.printError(oneLine(`watch: warning: URL changed from ${currentUrl} to ${url}`));
      }
      currentUrl = url;
    }
    const revision = ownField(result, "revision");
    if (revision !== undefined) currentRevision = revision;
    io.print(oneLine(message ?? `watch: deployed ${currentUrl ?? "(URL unavailable)"} revision ${currentRevision ?? "unknown"}`));
    return true;
  };
  const printStopped = () => {
    io.print(oneLine(`watch: stopped; ${currentUrl ?? "(URL unavailable)"} keeps serving revision ${currentRevision ?? "unknown"}`));
    io.print("watch: stop the deployment with omega deploy teardown --local-docker (use the same --project, --name and --prefix).");
  };

  const initial = await deploySafely();
  if (ownField(initial, "confirmationRequired") === true) return 2;
  if (!report(initial)) return 1;
  if (signal.aborted) { printStopped(); return 0; }

  return new Promise<number>((resolve) => {
    const pending = new Set<string>();
    let watcher: { close(): void } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deploying = false;
    let stopped = false;
    let settled = false;
    let exitCode = 0;

    const finish = () => {
      if (!stopped || deploying || settled) return;
      settled = true;
      if (exitCode !== 2) printStopped();
      resolve(exitCode);
    };
    const stop = (code: number) => {
      if (stopped) return;
      stopped = true;
      exitCode = code;
      signal.removeEventListener("abort", onAbort);
      if (timer !== undefined) clearTimeout(timer);
      pending.clear();
      watcher?.close();
      finish();
    };
    const onAbort = () => stop(0);
    const watcherFailed = () => {
      if (stopped) return;
      io.printError("watch: filesystem watcher failed; watching stopped");
      stop(1);
    };
    const redeploy = async (): Promise<void> => {
      timer = undefined;
      if (stopped || pending.size === 0) return;
      deploying = true;
      const changed = [...pending].sort();
      pending.clear();
      io.print(`watch: redeploying (${changed.length} changed: ${changed.slice(0, 3).map(oneLine).join(", ")}${changed.length > 3 ? "…" : ""})`);
      const result = await deploySafely();
      deploying = false;
      if (ownField(result, "confirmationRequired") === true) {
        if (stopped) { exitCode = 2; finish(); }
        else stop(2);
        return;
      }
      report(result);
      if (stopped) finish();
      // No timer can start a concurrent deployment; all events during this one share a single batch.
      else if (pending.size > 0) void redeploy();
    };
    const onChange = (relPath: string) => {
      if (stopped || ignoredPath(relPath)) return;
      pending.add(normalizedPath(relPath));
      if (deploying) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { void redeploy(); }, options.debounceMs ?? 300);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) { stop(0); return; }
    try {
      const watch = options.watch ?? ((dir: string, onFileChange: (relPath: string) => void) => {
        const handle = watchDirectory(dir, { recursive: true }, (_event, filename) => onFileChange(filename === null ? "." : filename.toString()));
        handle.on("error", watcherFailed);
        return handle;
      });
      watcher = watch(options.projectDir, onChange);
      // An injected watcher may abort synchronously before its handle has been returned.
      if (stopped) watcher.close();
      else io.print(oneLine(`watch: watching ${options.projectDir}; Ctrl-C stops watching`));
    } catch { watcherFailed(); }
  });
}
