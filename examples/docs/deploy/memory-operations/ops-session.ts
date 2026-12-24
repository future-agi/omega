/**
 * Plumbing for the memory operations drill; the page shows the transcript it prints, not this file.
 *
 * A session runs shell commands the way an operator types them, in a fresh temporary directory, with
 * `omega` resolving to this checkout's built CLI and a minimal environment: no model credentials, no
 * update check, no colour. The transcript replaces what changes between runs with stable
 * placeholders: memory and durable-run ids become `mem_1`, `memb_1`, `durable_run_1`, ... in order of
 * first appearance, and ISO times become `<time>`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const OMEGA_CLI = path.join(REPO, "packages", "cli", "dist", "index.js");

const ID = /\b(mem[a-z]*|ctxv|opr|durable_run)([_-])((?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|[0-9a-f]{64}|[0-9a-f]{8,16})\b/g;
const TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z\b/g;

export interface ShellRun {
  readonly command: string;
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class OpsSession {
  readonly dir: string;
  readonly runs: ShellRun[] = [];
  private readonly lines: string[] = [];
  private readonly aliases = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  private readonly bin: string;
  private readonly home: string;

  /** `ownHome`: HOME is a folder of its own, as on a real computer, so Omega's home files stay out of the session directory. */
  constructor(options: { readonly ownHome?: boolean } = {}) {
    this.dir = mkdtempSync(path.join(tmpdir(), "omega-memory-ops-"));
    // `omega` on the PATH is this checkout's CLI, as the Installation page's shell function makes it.
    this.bin = path.join(this.dir, ".bin");
    mkdirSync(this.bin);
    this.home = options.ownHome === true ? path.join(this.dir, ".home") : this.dir;
    mkdirSync(this.home, { recursive: true });
    const shim = path.join(this.bin, "omega");
    writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(OMEGA_CLI)} "$@"\n`);
    chmodSync(shim, 0o755);
  }

  /** Replace ids and times with their placeholders. */
  normalize(text: string): string {
    return text
      .replace(ID, (whole: string, prefix: string, separator: string) => {
        const known = this.aliases.get(whole);
        if (known !== undefined) return known;
        const n = (this.counters.get(prefix) ?? 0) + 1;
        this.counters.set(prefix, n);
        const alias = `${prefix}${separator}${n}`;
        this.aliases.set(whole, alias);
        return alias;
      })
      .replace(TIME, "<time>");
  }

  /** Run one command line with `sh -c` in the session directory, and add it to the transcript. */
  sh(command: string, options: { readonly hidden?: boolean } = {}): ShellRun {
    const result = spawnSync("sh", ["-c", command], {
      cwd: this.dir,
      encoding: "utf8",
      env: {
        PATH: `${this.bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: this.home,
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_TELEMETRY: "0",
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        TERM: "dumb"
      }
    });
    const run: ShellRun = {
      command,
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? ""
    };
    this.runs.push(run);
    if (options.hidden === true) return run;
    if (this.lines.length > 0) this.lines.push("");
    this.lines.push(`$ ${command}`);
    const output = `${run.stdout}${run.stderr}`.replace(/\n+$/, "");
    if (output.length > 0) this.lines.push(...this.normalize(output).split("\n"));
    if (run.status !== 0) this.lines.push(`(exit status ${run.status})`);
    return run;
  }

  /** A file in the session directory, as text. */
  read(name: string): string {
    return readFileSync(path.join(this.dir, name), "utf8");
  }

  /** The transcript so far: each command, its output, and the exit status of any that failed. */
  get transcript(): string {
    return this.lines.join("\n");
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
