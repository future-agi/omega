import { AsyncLocalStorage } from "node:async_hooks";

/** One value set for the current async path. Only the scope that set it can find the value. */
interface AsyncScopeFrame {
  readonly scope: WeakRef<object>;
}

/** The open scopes of the current async path, at most one frame for each. */
const frames = new AsyncLocalStorage<readonly AsyncScopeFrame[]>();

/**
 * An AsyncLocalStorage for an owner that a process makes again and again: a run, a turn, a session, a store.
 *
 * On Node 22 an AsyncLocalStorage stays switched on for the life of the process once `run` was called on it, and every
 * later promise copies a value for it. A server that makes one per run gets slower with each run. All scopes of this
 * package share the one storage above instead. Each reads its own value only, so a run of another owner inside this one
 * neither sees the value nor hides it.
 */
export class AsyncScope<T> {
  private readonly self = new WeakRef<object>(this);
  /** Kept here and not in the frame, so that a long async path does not hold what finished owners left behind. */
  private readonly values = new WeakMap<AsyncScopeFrame, T>();

  /** The value of the innermost `run` of this scope on the current async path. */
  getStore(): T | undefined {
    const frame = frames.getStore()?.find((open) => open.scope === this.self);
    return frame === undefined ? undefined : this.values.get(frame);
  }

  /** Runs `operation`, and all async work it starts, with `value`. */
  run<R, Args extends unknown[]>(value: T, operation: (...args: Args) => R, ...args: Args): R {
    const frame: AsyncScopeFrame = { scope: this.self };
    this.values.set(frame, value);
    return frames.run([...this.others(), frame], operation, ...args);
  }

  /**
   * Runs `operation`, and all async work it starts, without a value of this scope. The value stays hidden after an inner
   * `run` in it has ended, as on Node 24. `AsyncLocalStorage.exit` of Node 22 gives the outer value back there.
   */
  exit<R>(operation: () => R): R {
    return frames.run(this.others(), operation);
  }

  /** The frames of the other scopes. One whose owner is gone has no reader left, so it is dropped here. */
  private others(): readonly AsyncScopeFrame[] {
    return (frames.getStore() ?? []).filter(
      (open) => open.scope !== this.self && open.scope.deref() !== undefined,
    );
  }
}
