// Typed framing over Node's IPC channel between `omega dev` and its worker: one concern. A frame is a call
// (answered by exactly one reply: the acknowledgement, with a result or an error), a reply, or a one-way
// notice. A call made when the channel is closed, or still open when it closes, fails with the closing
// error, so no caller waits forever on a worker that is gone. Frames that are not this protocol's are
// ignored (the channel is Node's, and others may use it).

export const STUDIO_IPC_PROTOCOL = "omega-studio-ipc/1" as const;

/** Internal load-handshake evidence from the parent that actually constructed this worker.
 * Startup argv and Node environment authority come from the parent's fork inputs, never manifest env.
 * One exception: module-scope.ts's TSX_STARTUP snapshots the worker's cwd and TSX_ variable presence at module evaluation,
 * after the admitted tsx preload and before IPC/env handlers run. This is sound for the verified loader because it only
 * reads that state (no environment mutation or chdir), and every other preload stays refused. It relies on that loader
 * behavior and eager module evaluation, not a parent-side snapshot of those two inputs.
 * Null marks an ambiguous environment spelling; the bridge must refuse, not guess.
 */
export interface StudioWorkerStartup {
  readonly execArgv: readonly string[];
  readonly nodeOptions: string | null;
  readonly preserveSymlinks: string | null;
  readonly preserveSymlinksMain: string | null;
}

/** Additive load payload, kept here with the internal handshake rather than the public messages. */
export interface StudioWorkerLoadStartup {
  readonly startup?: StudioWorkerStartup;
  /** omega dev only: the folder of the tool journal it keeps by itself (dev-tool-journal.ts). */
  readonly toolJournalDir?: string;
  /** How long a module of the project may take to load; the worker's default when absent. */
  readonly importLimitMs?: number;
}

/** Call methods to [request, reply]. */
export type StudioIpcCallMap<T> = { readonly [K in keyof T]: readonly [unknown, unknown] };

/** An error as it crosses the channel: enough to rebuild it on the other side. */
export interface StudioIpcError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly status?: number;
  /** SQLite's own number for it: the server tells a file that another program holds by it (store/held-store.ts). */
  readonly errcode?: number;
  readonly details?: Record<string, unknown>;
}

type Frame =
  | { readonly p: typeof STUDIO_IPC_PROTOCOL; readonly t: "call"; readonly id: number; readonly m: string; readonly d: unknown }
  | { readonly p: typeof STUDIO_IPC_PROTOCOL; readonly t: "ok"; readonly id: number; readonly d: unknown }
  | { readonly p: typeof STUDIO_IPC_PROTOCOL; readonly t: "err"; readonly id: number; readonly e: StudioIpcError }
  | { readonly p: typeof STUDIO_IPC_PROTOCOL; readonly t: "note"; readonly m: string; readonly d: unknown };

/** The two ends of Node's IPC channel: a ChildProcess in the parent, `process` in the worker. */
export interface StudioIpcChannel {
  send?(message: unknown, callback?: (error: Error | null) => void): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  off(event: "message", listener: (message: unknown) => void): unknown;
}

/** An error the other side threw, rebuilt here with its name, code, status and details. */
export class StudioIpcRemoteError extends Error {
  readonly code: string | undefined;
  readonly status: number | undefined;
  readonly errcode: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(error: StudioIpcError) {
    super(error.message);
    this.name = error.name;
    this.code = error.code;
    this.status = error.status;
    this.errcode = error.errcode;
    this.details = error.details;
  }
}

/** The reply to a call could not be sent over the channel; the caller gets this error instead of the reply. */
export class StudioIpcReplyNotSentError extends Error {
  readonly code = "ipc_reply_not_sent";

  constructor(method: string, cause: Error) {
    super(`The reply to the IPC call ${JSON.stringify(method)} could not be sent: ${cause.name}: ${cause.message}`);
    this.name = "StudioIpcReplyNotSentError";
  }
}

export function toIpcError(error: unknown): StudioIpcError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const extra = error as Error & { code?: unknown; status?: unknown; errcode?: unknown; details?: unknown };
  return {
    name: error.name, message: error.message,
    ...(typeof extra.code === "string" ? { code: extra.code } : {}),
    ...(typeof extra.status === "number" ? { status: extra.status } : {}),
    ...(typeof extra.errcode === "number" ? { errcode: extra.errcode } : {}),
    ...(extra.details !== null && typeof extra.details === "object" ? { details: JSON.parse(JSON.stringify(extra.details)) as Record<string, unknown> } : {})
  };
}

export class StudioIpc<Out extends StudioIpcCallMap<Out>, In extends StudioIpcCallMap<In>, OutNotice extends object, InNotice extends object> {
  private nextId = 1;
  private closedWith: Error | undefined;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly handlers = new Map<string, (payload: unknown) => unknown>();
  private readonly noticeHandlers = new Map<string, (payload: unknown) => void>();
  private readonly listener = (message: unknown) => { this.receive(message); };

  constructor(private readonly channel: StudioIpcChannel) {
    channel.on("message", this.listener);
  }

  get closed(): boolean { return this.closedWith !== undefined; }

  /** Calls `method` on the other side and resolves with its reply (its acknowledgement). */
  call<M extends keyof Out & string>(method: M, payload: Out[M][0]): Promise<Out[M][1]> {
    if (this.closedWith !== undefined) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise<Out[M][1]>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.send({ p: STUDIO_IPC_PROTOCOL, t: "call", id, m: method, d: payload }, (error) => {
        if (error === null || !this.pending.has(id)) return;
        this.pending.delete(id);
        reject(this.closedWith ?? error);
      });
    });
  }

  /** Answers calls to `method`: the returned value is the reply, a throw is sent as the error. */
  handle<M extends keyof In & string>(method: M, handler: (payload: In[M][0]) => In[M][1] | Promise<In[M][1]>): void {
    this.handlers.set(method, handler as (payload: unknown) => unknown);
  }

  notify<M extends keyof OutNotice & string>(method: M, payload: OutNotice[M]): void {
    if (this.closedWith === undefined) this.send({ p: STUDIO_IPC_PROTOCOL, t: "note", m: method, d: payload }, () => undefined);
  }

  onNotice<M extends keyof InNotice & string>(method: M, handler: (payload: InNotice[M]) => void): void {
    this.noticeHandlers.set(method, handler as (payload: unknown) => void);
  }

  /** Stops listening; every pending call fails with `error`, and so does every later one. */
  close(error: Error): void {
    if (this.closedWith !== undefined) return;
    this.closedWith = error;
    this.channel.off("message", this.listener);
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  private send(frame: Frame, done: (error: Error | null) => void): void {
    if (this.channel.send === undefined) { done(new Error("This process has no IPC channel")); return; }
    try { this.channel.send(frame, (error) => done(error ?? null)); }
    catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
  }

  private receive(message: unknown): void {
    if (this.closedWith !== undefined || !isFrame(message)) return;
    if (message.t === "note") { this.noticeHandlers.get(message.m)?.(message.d); return; }
    if (message.t === "call") { void this.answer(message.id, message.m, message.d); return; }
    const waiting = this.pending.get(message.id);
    if (waiting === undefined) return;
    this.pending.delete(message.id);
    if (message.t === "ok") waiting.resolve(message.d);
    else waiting.reject(new StudioIpcRemoteError(message.e));
  }

  private async answer(id: number, method: string, payload: unknown): Promise<void> {
    const handler = this.handlers.get(method);
    let frame: Frame;
    try {
      if (handler === undefined) throw new Error(`No handler for the IPC call ${JSON.stringify(method)}`);
      frame = { p: STUDIO_IPC_PROTOCOL, t: "ok", id, d: await handler(payload) ?? null };
    } catch (error) { frame = { p: STUDIO_IPC_PROTOCOL, t: "err", id, e: toIpcError(error) }; }
    if (this.closedWith !== undefined) return;
    // A reply the channel could not take (too large to serialize, say) is answered with a typed error, so the caller does not wait on it.
    this.send(frame, (error) => {
      if (error === null || this.closedWith !== undefined) return;
      this.send({ p: STUDIO_IPC_PROTOCOL, t: "err", id, e: toIpcError(new StudioIpcReplyNotSentError(method, error)) }, () => undefined);
    });
  }
}

function isFrame(value: unknown): value is Frame {
  if (value === null || typeof value !== "object") return false;
  const frame = value as Record<string, unknown>;
  if (frame.p !== STUDIO_IPC_PROTOCOL) return false;
  if (frame.t === "note") return typeof frame.m === "string";
  if (typeof frame.id !== "number") return false;
  if (frame.t === "call") return typeof frame.m === "string";
  if (frame.t === "err") return frame.e !== null && typeof frame.e === "object" && typeof (frame.e as StudioIpcError).message === "string";
  return frame.t === "ok";
}
