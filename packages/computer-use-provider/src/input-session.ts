/**
 * The persistent input session: ONE long-lived `docker exec --interactive <container> perl -e <reader>` that
 * runs every xdotool input command of a desktop, in place of one `docker exec` per action (about 74 ms each).
 *
 * The host writes one request line per command and waits for its acknowledgement line:
 *
 * - request: `<seq> =<hex arg> =<hex arg> …`, the xdotool arguments after the program name. Every
 *   argument is hex, so text with quotes, newlines, `$()` or backticks reaches xdotool as the same bytes
 *   and no shell ever sees it. The reader runs only the fixed program `xdotool`, through `exec` with an
 *   argument list (no shell), and refuses a line that is not exactly this shape.
 * - acknowledgement: `A <seq> <exit status> =<hex stderr>`; the reader prints `READY` once when it starts.
 *
 * The arguments come from the same builders the per-action path uses ({@link xdotoolCommand} and the
 * keydown/keyup/mousedown commands of `performXdotoolInput`); this module only carries them.
 */
import { spawn } from "node:child_process";

/** The image's xdotool, by absolute path: the reader and the per-action exec run this program and no other. */
export const XDOTOOL_PATH = "/usr/bin/xdotool";

/** The reader the session runs inside the desktop (`perl` is part of the image's base system). */
export const INPUT_SESSION_READER = String.raw`
use strict; use warnings; use POSIX ();
$| = 1; $SIG{PIPE} = "IGNORE";
print "READY\n";
sub ack { my ($seq, $code, $err) = @_; print "A $seq $code =" . unpack("H*", $err) . "\n"; }
while (defined(my $line = <STDIN>)) {
  last unless $line =~ s/\n\z//; # a line cut before its newline (a killed docker CLI) is not a request
  my ($seq, @enc) = split / /, $line, -1;
  next unless defined $seq && $seq =~ /^[0-9]{1,15}$/;
  my $bad = 0;
  for my $e (@enc) { $bad = 1 unless $e =~ m{^=(?:[0-9a-f]{2})*$}; }
  if ($bad || !@enc) { ack($seq, 125, "malformed input line"); next; }
  my @argv = map { pack("H*", substr($_, 1)) } @enc;
  if (grep { index($_, "\0") >= 0 } @argv) { ack($seq, 125, "NUL in argument"); next; }
  pipe(my $r, my $w) or do { ack($seq, 126, "pipe failed"); next; };
  my $pid = fork();
  if (!defined $pid) { ack($seq, 126, "fork failed"); next; }
  if ($pid == 0) {
    close $r;
    open(STDIN, "<", "/dev/null"); open(STDOUT, ">", "/dev/null"); open(STDERR, ">&", $w);
    { exec { "/usr/bin/xdotool" } "xdotool", @argv; }
    POSIX::_exit(127);
  }
  close $w;
  my ($err, $buf) = ("", "");
  while (read($r, $buf, 4096)) { $err .= $buf if length($err) < 2048; }
  close $r;
  waitpid($pid, 0);
  my $st = $?;
  ack($seq, ($st & 127) ? 128 + ($st & 127) : ($st >> 8), substr($err, 0, 2048));
}
`;

/** What one xdotool command ended with inside the desktop. */
export interface InputSessionResult {
  readonly code: number;
  readonly stderr: string;
}

/** The process end of a session: tests pass a stand-in; the default is a real `docker exec`. */
export interface InputSessionProcess {
  /** Writes text to the reader's stdin. */
  write(text: string): void;
  /** Ends the process (closing its stdin makes the reader exit). Idempotent. */
  kill(): void;
  /** Whether the process should keep the host's event loop alive: true while a command or the READY line is awaited, false while idle. */
  hold?(busy: boolean): void;
}

/** Callbacks a spawner wires to the process it starts. */
export interface InputSessionHandlers {
  /** One complete stdout line, without its newline. */
  onLine(line: string): void;
  /** The process ended (or could not start). Called once. */
  onExit(exit: { readonly code: number | null; readonly stderr: string }): void;
}

/** Starts the session process: `argv` is the whole command, `argv[0]` the program (docker). */
export type InputSessionSpawner = (argv: readonly string[], handlers: InputSessionHandlers) => InputSessionProcess;

/** The session ended before this command's acknowledgement, so the command may or may not have run. */
export class InputSessionLostError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InputSessionLostError";
  }
}

/** The session did not become ready, or was closed or dead when a command was to be sent: nothing was sent. */
export class InputSessionUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InputSessionUnavailableError";
  }
}

/** A command was refused before it was sent (an argument holds a NUL, or another command is in flight): a caller error, not a session failure. */
export class InputSessionUsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InputSessionUsageError";
  }
}

/** The session did not print READY within the deadline the caller gave. The session is left as it is. */
export class InputSessionReadyTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputSessionReadyTimeoutError";
  }
}

/** The default spawner: `child_process.spawn`, no shell. */
export const spawnInputSession: InputSessionSpawner = (argv, handlers) => {
  const [program, ...args] = argv;
  let ended = false;
  let stderr = "";
  const end = (code: number | null) => {
    if (ended) return;
    ended = true;
    handlers.onExit({ code, stderr });
  };
  if (program === undefined) {
    queueMicrotask(() => end(null));
    return { write: () => undefined, kill: () => undefined };
  }
  const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
  const streams = [child.stdin, child.stdout, child.stderr] as unknown as { ref?: () => void; unref?: () => void }[];
  const hold = (busy: boolean) => {
    for (const handle of [child as unknown as { ref(): void; unref(): void }, ...streams]) {
      if (busy) handle.ref?.(); else handle.unref?.();
    }
  };
  hold(true); // the READY wait keeps the loop alive; idle does not
  let pending = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    if (pending.length > 1024 * 1024) { child.kill("SIGKILL"); return; }
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (!ended) handlers.onLine(line);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString("utf8"); });
  child.on("error", (error) => { stderr += error.message; end(null); });
  child.on("close", (code) => end(code));
  child.stdin.on("error", () => undefined);
  return {
    hold,
    write: (text) => { child.stdin.write(text); },
    kill: () => {
      child.stdin.end();
      child.kill("SIGKILL");
    }
  };
};

/** The host side of one session: one command in flight, matched by sequence number. */
export class InputSession {
  private readonly process: InputSessionProcess;
  private seq = 0;
  private dead: string | undefined;
  private ready: Promise<void>;
  private markReady!: () => void;
  private markFailed!: (error: Error) => void;
  private inflight: { readonly seq: number; readonly resolve: (r: InputSessionResult) => void; readonly reject: (e: Error) => void } | undefined;

  constructor(argv: readonly string[], spawner: InputSessionSpawner) {
    this.ready = new Promise<void>((resolve, reject) => { this.markReady = resolve; this.markFailed = reject; });
    this.ready.catch(() => undefined);
    try {
      this.process = spawner(argv, {
        onLine: (line) => this.onLine(line),
        onExit: (exit) => this.die(`the input session ended (exit ${String(exit.code)})${exit.stderr.trim() ? `: ${exit.stderr.trim().slice(0, 300)}` : ""}`)
      });
    } catch (error) {
      this.dead = "the input session could not start";
      this.process = { write: () => undefined, kill: () => undefined };
      this.markFailed(new InputSessionUnavailableError(this.dead, { cause: error }));
    }
  }

  /** Whether the session can still take a command. */
  get alive(): boolean {
    return this.dead === undefined;
  }

  /**
   * Resolves when the reader printed READY; rejects with {@link InputSessionUnavailableError} when the session died first
   * and with {@link InputSessionReadyTimeoutError} when `timeoutMs` passed first (the session is left running).
   */
  whenReady(timeoutMs?: number): Promise<void> {
    if (timeoutMs === undefined) return this.ready;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new InputSessionReadyTimeoutError("the input session did not become ready in time")), timeoutMs);
      this.ready.then(() => { clearTimeout(timer); resolve(); }, (error: unknown) => { clearTimeout(timer); reject(error); });
    });
  }

  /**
   * Runs `xdotool <args>` in the desktop and resolves with its exit status. Rejects with
   * {@link InputSessionUnavailableError} when nothing was sent (dead, closed or not ready) and with
   * {@link InputSessionLostError} when the session ended before the acknowledgement.
   */
  async run(args: readonly string[], timeoutMs: number): Promise<InputSessionResult & { readonly timedOut: boolean }> {
    await this.ready;
    if (this.dead !== undefined) throw new InputSessionUnavailableError(this.dead);
    if (this.inflight !== undefined) throw new InputSessionUsageError("the input session already has a command in flight");
    for (const arg of args) if (arg.includes("\0")) throw new InputSessionUsageError("an input argument holds a NUL byte");
    const seq = ++this.seq;
    const line = `${seq} ${args.map((arg) => `=${Buffer.from(arg, "utf8").toString("hex")}`).join(" ")}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight = undefined;
        this.die("the input command timed out");
        resolve({ code: -1, stderr: "", timedOut: true });
      }, timeoutMs);
      this.inflight = {
        seq,
        resolve: (result) => { clearTimeout(timer); this.process.hold?.(false); resolve({ ...result, timedOut: false }); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      };
      try {
        this.process.hold?.(true);
        this.process.write(line);
      } catch (error) {
        this.inflight = undefined;
        clearTimeout(timer);
        this.die("the input session could not be written to");
        reject(new InputSessionLostError("the input session could not be written to", { cause: error }));
      }
    });
  }

  /** Kills the session; a command in flight is rejected as lost. Idempotent. */
  close(reason = "the input session was closed"): void {
    this.die(reason);
    this.process.kill();
  }

  private onLine(line: string): void {
    if (line === "READY") {
      this.process.hold?.(false);
      this.markReady();
      return;
    }
    const match = /^A (\d+) (\d+) =((?:[0-9a-f]{2})*)$/.exec(line);
    const inflight = this.inflight;
    if (match === null || inflight === undefined || Number(match[1]) !== inflight.seq) {
      // An acknowledgement nobody waits for, or one out of order, means the stream cannot be trusted.
      this.close("the input session answered out of order");
      return;
    }
    this.inflight = undefined;
    inflight.resolve({ code: Number(match[2]), stderr: Buffer.from(match[3]!, "hex").toString("utf8") });
  }

  private die(reason: string): void {
    if (this.dead !== undefined) return;
    this.dead = reason;
    this.markFailed(new InputSessionUnavailableError(reason));
    const inflight = this.inflight;
    this.inflight = undefined;
    inflight?.reject(new InputSessionLostError(reason));
    this.process.kill();
  }
}
