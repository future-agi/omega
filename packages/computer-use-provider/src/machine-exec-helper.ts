/**
 * One long-lived helper process inside a machine container that runs a desktop's short commands (an input, a capture) without a
 * `docker exec` and a shell wrapper for each: the helper reads a request from its stdin, runs the command, and answers with the exit code,
 * stdout and stderr as bytes. A command costs the command itself, not a new exec. It is an optimization of the executor, with the same
 * answers: a command it cannot take, a call that overlaps another, and a helper that is not ready or could not start go to the
 * plain executor, which has not run anything. A helper that ends or times out while it holds a request rejects that call, as an
 * executor that was cut off does: the command may have run.
 */
import type { StreamingProcess } from "./command-runner.js";
import type { SandboxExec, SandboxStream } from "./sandbox-desktop.js";

/** The most bytes of stdout one command may return, as the executor over a provider caps it: 32 MiB. */
const MAX_OUTPUT_BYTES = 33_554_432;
/** The most bytes of a command's stderr kept (its tail), as the provider's wrapper keeps. */
const MAX_STDERR_BYTES = 4096;
/** The marker the helper writes once it is reading requests. */
const READY = 0x52;
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * The helper, run by `perl -e`. Request: a 4-byte length, then NUL-separated fields: the count of environment entries, those entries
 * (`NAME=value`), then the program and its arguments. Answer: exit status, stdout length and stderr length (4 bytes each), then both.
 * Output goes to files, so a command that leaves a process running cannot hold a pipe open. A signal reports as 128 plus its number.
 */
export const HELPER_SCRIPT = String.raw`$|=1; binmode STDIN; binmode STDOUT;
my $d = "/tmp/.omega-helper-$$"; mkdir $d, 0700 or die "no scratch directory\n";
my $child = 0;
END { unless ($child) { unlink "$d/o", "$d/e"; rmdir $d; } }
sub rd { my ($n) = @_; my $b = ""; while (length($b) < $n) { my $r = sysread(STDIN, $b, $n - length($b), length($b)); return undef unless $r; } return $b; }
sub slurp { my ($f) = @_; open(my $h, "<:raw", $f) or return ""; local $/; my $c = <$h>; close $h; return defined $c ? $c : ""; }
sub wr { my ($b) = @_; my $o = 0; while ($o < length($b)) { my $w = syswrite(STDOUT, $b, 65536, $o); die "write failed\n" unless defined $w; $o += $w; } }
wr("R");
for (;;) {
  my $h = rd(4); last unless defined $h;
  my $p = rd(unpack("N", $h)); last unless defined $p;
  my @f = split /\0/, $p, -1; my $ne = shift @f; my @env = splice(@f, 0, $ne);
  my $pid = fork;
  if (!defined $pid) { wr(pack("NNN", 125, 0, 0)); next; }
  if (!$pid) {
    $child = 1;
    for (@env) { my ($k, $v) = split /=/, $_, 2; $ENV{$k} = $v; }
    open(STDIN, "<", "/dev/null"); open(STDOUT, ">", "$d/o"); open(STDERR, ">", "$d/e");
    exec { $f[0] } @f; print STDERR "$f[0]: not found or not executable\n"; exit 127;
  }
  waitpid($pid, 0);
  my $st = ($? & 127) ? 128 + ($? & 127) : ($? >> 8);
  my $o = slurp("$d/o"); my $e = slurp("$d/e"); $e = substr($e, -4096) if length($e) > 4096;
  wr(pack("NNN", $st, length($o), length($e)) . $o . $e);
}
`;

export interface PersistentExecOptions {
  /** Starts a command in the machine with stdin open; its process must support `write`. */
  readonly stream: SandboxStream;
  /** The plain executor: every call the helper cannot take, and every call made before it is ready. */
  readonly exec: SandboxExec;
  /** Whether the helper may run this command. */
  readonly eligible: (command: string, args: readonly string[]) => boolean;
}

export interface PersistentExec {
  readonly exec: SandboxExec;
  /** Starts the helper in the background, so a later command finds it ready. Never rejects. */
  warm(): void;
  /** Ends the helper. Safe to call again. */
  close(): void;
}

function frame(env: Readonly<Record<string, string>>, command: string, args: readonly string[]): Uint8Array {
  const entries = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  const fields = [String(entries.length), ...entries, command, ...args];
  for (const field of fields) if (field.includes("\0")) throw new Error("a command field holds a NUL byte");
  const body = Buffer.from(fields.join("\0"), "utf8");
  const out = Buffer.alloc(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

class Helper {
  private chunks: Buffer[] = [];
  private size = 0;
  private ready = false;
  private ended = false;
  private onChange: (() => void) | undefined;
  constructor(private readonly process: StreamingProcess) {
    process.onStdout((chunk) => {
      this.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.size += chunk.byteLength;
      this.step();
    });
    process.onExit(() => { this.ended = true; this.onChange?.(); });
  }
  get isReady(): boolean { return this.ready && !this.ended; }
  get isEnded(): boolean { return this.ended; }
  private step(): void {
    if (!this.ready && this.size > 0) {
      const all = Buffer.concat(this.chunks);
      if (all[0] === READY) {
        this.ready = true;
        this.chunks = all.length > 1 ? [all.subarray(1)] : [];
        this.size = all.length - 1;
      } else {
        this.kill();
        return;
      }
    }
    this.onChange?.();
  }
  kill(): void {
    this.ended = true;
    this.process.kill();
    this.onChange?.();
  }
  /** The next whole answer, or an error when the helper ends or the time runs out. */
  answer(request: Uint8Array, timeoutMs: number): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.kill(); }, timeoutMs);
      const settle = (): void => {
        if (this.size >= 12) {
          const all = Buffer.concat(this.chunks);
          this.chunks = [all];
          const outLen = all.readUInt32BE(4);
          const errLen = all.readUInt32BE(8);
          if (outLen > MAX_OUTPUT_BYTES || errLen > MAX_STDERR_BYTES) { fail(new Error("the helper's answer was out of bounds")); return; }
          if (all.length >= 12 + outLen + errLen) {
            clearTimeout(timer);
            this.onChange = undefined;
            this.chunks = [];
            this.size = 0;
            resolve({
              exitCode: all.readUInt32BE(0),
              stdout: new Uint8Array(all.buffer, all.byteOffset + 12, outLen),
              stderr: all.subarray(12 + outLen, 12 + outLen + errLen).toString("utf8")
            });
            return;
          }
        }
        if (this.ended) fail(new Error("the helper ended before it answered"));
      };
      const fail = (error: Error): void => {
        clearTimeout(timer);
        this.onChange = undefined;
        this.kill();
        reject(error);
      };
      this.onChange = settle;
      try {
        if (this.process.write === undefined) throw new Error("the helper's process cannot be written to");
        this.process.write(request);
      } catch (error) {
        fail(error as Error);
        return;
      }
      settle();
    });
  }
  waitReady(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.isReady) { resolve(true); return; }
      const timer = setTimeout(() => { this.onChange = undefined; this.kill(); resolve(false); }, timeoutMs);
      this.onChange = () => {
        if (this.isReady || this.ended) { clearTimeout(timer); this.onChange = undefined; resolve(this.isReady); }
      };
    });
  }
}

/** Runs the desktop's short commands through one persistent helper when it is ready and idle, and through `options.exec` otherwise. */
export function createPersistentExec(options: PersistentExecOptions): PersistentExec {
  let helper: Helper | undefined;
  let starting: Promise<void> | undefined;
  let busy = false;
  let closed = false;
  let failedStarts = 0;

  const start = (): void => {
    if (closed || starting !== undefined || (helper !== undefined && !helper.isEnded) || failedStarts >= 3) return;
    let process: StreamingProcess;
    try {
      process = options.stream("perl", ["-e", HELPER_SCRIPT]);
    } catch {
      failedStarts += 1;
      return;
    }
    const next = new Helper(process);
    starting = next.waitReady(10_000).then((ok) => {
      starting = undefined;
      if (ok && !closed) { helper = next; failedStarts = 0; } else { next.kill(); failedStarts += 1; }
    });
  };

  const exec: SandboxExec = async (command, args, execOptions) => {
    if (closed || execOptions?.stdin !== undefined || !options.eligible(command, args)) return options.exec(command, args, execOptions);
    if (busy || helper === undefined || !helper.isReady) {
      start();
      return options.exec(command, args, execOptions);
    }
    let request: Uint8Array;
    try {
      request = frame(execOptions?.env ?? {}, command, args);
    } catch {
      return options.exec(command, args, execOptions);
    }
    busy = true;
    const using = helper;
    try {
      return await using.answer(request, execOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    } finally {
      busy = false;
      if (using.isEnded) { if (helper === using) helper = undefined; start(); }
    }
  };

  return {
    exec,
    warm: start,
    close() {
      closed = true;
      helper?.kill();
      helper = undefined;
    }
  };
}
